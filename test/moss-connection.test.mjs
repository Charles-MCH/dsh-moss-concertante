// Tests for src/moss/connection.ts against the local mock MOSS server.
// Uses a real `ws` client/server pair on a random port (port: 0).
// Node >= 23.6 executes the TypeScript source directly (type stripping).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { startMockMoss } from './helpers/mock-moss-server.mjs';
import {
  MossConnection,
  MossConnectionError,
  MossServerError,
  MossValidationError,
  MOSS_DEFAULT_TIMING,
  MOSS_PROTOCOL_LIMITS,
  DEFAULT_OUTPUT_SAMPLE_RATE,
  MAX_UPLINK_AUDIO_FRAME_BYTES,
  computeBackoffDelay,
  unicodeLength,
} from '../src/moss/connection.ts';

const API_KEY = 'sk-test-SUPER-SECRET-key-12345';
const USER = 'user-mock-stable';
const MODEL = 'moss-live-1.0';
const ECHO_TOOL = {
  type: 'function',
  name: 'echo',
  description: '回声测试工具：原样返回传入的文本',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

const RECORDER_EVENTS = [
  'state',
  'error',
  'fatal',
  'session-attached',
  'session-changed',
  'reconnected',
  'rate-limited',
  'audio',
  'audio-context',
  'audio-done',
  'audio-stop',
  'append-acked',
  'append-timeout',
  'append-rejected',
  'delegation-created',
  'delegation-cancelled',
  'function-call',
  'pong',
  'session-closed',
  'session-paused',
  'session-resumed',
  'tool-output-created',
  'frame',
];

/** Record every connection event and provide `waitFor(event, {pred, timeout, after})`. */
function createRecorder(conn) {
  const events = [];
  const waiters = new Set();
  for (const name of RECORDER_EVENTS) {
    conn.on(name, (payload) => {
      events.push({ name, payload, index: events.length, at: Date.now() });
      for (const w of [...waiters]) {
        if (w.name !== name) continue;
        let matched = false;
        try {
          matched = w.pred(payload);
        } catch {
          matched = false;
        }
        if (matched) {
          waiters.delete(w);
          clearTimeout(w.timer);
          w.resolve(payload);
        }
      }
    });
  }
  function waitFor(name, { pred = () => true, timeout = 4000, after = 0 } = {}) {
    for (let i = after; i < events.length; i += 1) {
      if (events[i].name === name && pred(events[i].payload)) return Promise.resolve(events[i].payload);
    }
    return new Promise((resolve, reject) => {
      const w = { name, pred, resolve };
      w.timer = setTimeout(() => {
        waiters.delete(w);
        reject(new Error(`timeout waiting for "${name}" (${timeout}ms); seen events: ${events.map((e) => e.name).join(', ')}`));
      }, timeout);
      waiters.add(w);
    });
  }
  return {
    events,
    waitFor,
    states: () => events.filter((e) => e.name === 'state').map((e) => e.payload),
    payloads: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
    count: (name) => events.filter((e) => e.name === name).length,
    last: (name) => {
      const list = events.filter((e) => e.name === name);
      return list.length ? list[list.length - 1].payload : undefined;
    },
  };
}

function makeConn(mock, overrides = {}) {
  return new MossConnection({
    url: mock.url,
    apiKey: API_KEY,
    userId: USER,
    model: MODEL,
    heartbeatIntervalMs: 0, // heartbeat is opt-in for the dedicated heartbeat tests
    initialBackoffMs: 40,
    maxBackoffMs: 160,
    maxRateLimitBackoffMs: 200,
    attachTimeoutMs: 1500,
    closeTimeoutMs: 2000,
    ...overrides,
  });
}

function track(t, mock, conn) {
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    try {
      await mock.close();
    } catch {
      /* ignore */
    }
  });
}

async function setup(t, mockOptions = {}, connOptions = {}) {
  const mock = await startMockMoss({ port: 0, sessionId: 'sess-A-0001', ...mockOptions });
  const conn = makeConn(mock, connOptions);
  const rec = createRecorder(conn);
  track(t, mock, conn);
  return { mock, conn, rec };
}

async function eventually(fn, { timeout = 3000, interval = 10 } = {}) {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = fn();
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`eventually() timed out after ${timeout}ms`);
    await delay(interval);
  }
}

// ---------------------------------------------------------------------------
// constants / pure helpers
// ---------------------------------------------------------------------------

test('default timing constants and backoff curve match the M0/spec values', () => {
  assert.equal(MOSS_DEFAULT_TIMING.initialBackoffMs, 1000);
  assert.equal(MOSS_DEFAULT_TIMING.maxBackoffMs, 30000);
  assert.equal(MOSS_DEFAULT_TIMING.maxRateLimitBackoffMs, 90000);
  assert.equal(MOSS_DEFAULT_TIMING.heartbeatIntervalMs, 30000);
  assert.equal(MOSS_DEFAULT_TIMING.appendAckTimeoutMs, 15000);
  assert.equal(MOSS_DEFAULT_TIMING.closeTimeoutMs, 3000);
  assert.equal(MOSS_DEFAULT_TIMING.configureTimeoutMs, 10000);
  assert.equal(MOSS_PROTOCOL_LIMITS.instructionsMaxChars, 16000);
  assert.equal(MOSS_PROTOCOL_LIMITS.toolsMax, 128);
  assert.equal(MOSS_PROTOCOL_LIMITS.appendMaxChars, 2000);
  assert.equal(MOSS_PROTOCOL_LIMITS.inputSampleRate, 16000);
  assert.equal(MOSS_PROTOCOL_LIMITS.inputFrameBytes, 640);

  const ordinary = [1, 2, 3, 4, 5, 6, 7].map((a) => computeBackoffDelay(a, 1000, 30000));
  assert.deepEqual(ordinary, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  const rateLimited = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((a) => computeBackoffDelay(a, 1000, 90000));
  assert.deepEqual(rateLimited, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 90000, 90000]);
  assert.equal(computeBackoffDelay(50, 1000, 90000), 90000);

  // Unicode code points, not UTF-16 units / bytes
  assert.equal(unicodeLength('😀啊a'), 3);
  assert.equal(unicodeLength('a'.repeat(16000)), 16000);
  assert.equal(unicodeLength('😀'.repeat(16000)), 16000);
});

test('constructor validates arguments and never embeds credentials in the URL', () => {
  assert.throws(() => new MossConnection({ url: 'https://example.com', apiKey: 'k', userId: 'u' }), TypeError);
  assert.throws(() => new MossConnection({ url: 'wss://user:pass@example.com/ws', apiKey: 'k', userId: 'u' }), TypeError);
  assert.throws(() => new MossConnection({ url: 'wss://example.com/ws', apiKey: '', userId: 'u' }), TypeError);
  assert.throws(() => new MossConnection({ url: 'wss://example.com/ws', apiKey: 'a\r\nb', userId: 'u' }), TypeError);
  assert.throws(() => new MossConnection({ url: 'wss://example.com/ws', apiKey: 'k', userId: '' }), TypeError);
  assert.throws(() => new MossConnection({ url: 'wss://example.com/ws', apiKey: 'k', userId: 'u', defaultOutputSampleRate: 44100 }), TypeError);
});

test('mock defaults: accelerated WS Ping every 100ms, parks after 2 missed pongs', async (t) => {
  const mock = await startMockMoss({ port: 0 });
  t.after(() => mock.close());
  assert.equal(mock.settings.pingIntervalMs, 100);
  assert.equal(mock.settings.parkOnMissingPong, true);
  assert.equal(mock.settings.parkAfterMissedPings, 2);
  assert.equal(mock.url.startsWith('ws://127.0.0.1:'), true);
});

// ---------------------------------------------------------------------------
// attach
// ---------------------------------------------------------------------------

test('attach: model/user live in the URL query, auth only in the header, attach body matches M0', async (t) => {
  const { mock, conn, rec } = await setup(t);
  assert.equal(conn.state, 'idle');
  const info = await conn.connect();
  assert.equal(info.sessionId, 'sess-A-0001');
  assert.equal(info.requested, null);
  assert.equal(info.reconnected, false);
  assert.equal(info.sameSession, null);
  assert.equal(info.actualModelId, 'moss-live-1.1-mock');
  assert.equal(info.memoryScope, 'user');
  assert.equal(info.delegation, 'client');
  assert.equal(conn.state, 'attached');
  assert.equal(conn.sessionId, 'sess-A-0001');
  assert.deepEqual(conn.lastAttach, info);

  // upgrade request
  assert.equal(mock.state.upgrades.length, 1);
  const upgrade = mock.state.upgrades[0];
  assert.equal(upgrade.status, 101);
  const upgradeUrl = new URL(upgrade.url, 'ws://placeholder');
  assert.equal(upgradeUrl.pathname, '/v1/realtime');
  assert.equal(upgradeUrl.searchParams.get('user'), USER);
  assert.equal(upgradeUrl.searchParams.get('model'), MODEL);
  assert.equal(upgrade.url.includes(API_KEY), false);
  assert.equal(upgradeUrl.searchParams.has('apiKey'), false);
  assert.equal(upgrade.headers.authorization, `Bearer ${API_KEY}`);

  // attach_session frame
  const attaches = mock.received('attach_session');
  assert.equal(attaches.length, 1);
  assert.deepEqual(attaches[0].frame, {
    action: 'attach_session',
    session_id: null,
    memory_scope: 'user',
    delegation: { type: 'client' },
  });
  assert.equal('user' in attaches[0].frame, false);

  // events / state machine
  assert.deepEqual(rec.states(), ['connecting', 'attached']);
  assert.equal(rec.count('session-attached'), 1);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(rec.count('session-changed'), 0);
  assert.ok(rec.payloads('frame').some((f) => f.action === 'session_attached' && f.data.session_id === 'sess-A-0001'));

  // connect() is idempotent while attached
  const again = await conn.connect();
  assert.equal(again.sessionId, 'sess-A-0001');
  assert.equal(mock.received('attach_session').length, 1);

  // connect() with an optional requested session id is sent as session_id
  // (covered separately with a second mock below)
});

test('connect(sessionId) sends the requested id and reports a server-assigned different id via session-changed', async (t) => {
  const mock = await startMockMoss({ port: 0, sessionId: 'sess-actual-0001' });
  const conn = makeConn(mock);
  const rec = createRecorder(conn);
  track(t, mock, conn);
  const info = await conn.connect('sess-requested-unknown');
  assert.equal(info.sessionId, 'sess-actual-0001');
  assert.equal(info.requested, 'sess-requested-unknown');
  assert.equal(info.sameSession, false);
  assert.equal(info.reconnected, false);
  assert.deepEqual(rec.payloads('session-changed'), [{ requested: 'sess-requested-unknown', actual: 'sess-actual-0001' }]);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(mock.received('attach_session')[0].frame.session_id, 'sess-requested-unknown');
  assert.equal(conn.sessionId, 'sess-actual-0001');
});

// ---------------------------------------------------------------------------
// configure
// ---------------------------------------------------------------------------

test('configure rejects oversized / unsupported input locally before sending any frame', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();

  const rejectsWith = (promise, code) => assert.rejects(promise, (err) => err instanceof MossValidationError && err.code === code);

  await rejectsWith(conn.configure({ instructions: 'a'.repeat(16001) }), 'INSTRUCTIONS_TOO_LONG');
  await rejectsWith(conn.configure({ instructions: '啊'.repeat(16001) }), 'INSTRUCTIONS_TOO_LONG');
  await rejectsWith(conn.configure({ instructions: '😀'.repeat(16001) }), 'INSTRUCTIONS_TOO_LONG');
  await rejectsWith(
    conn.configure({ tools: Array.from({ length: 129 }, (_, i) => ({ type: 'function', name: `t${i}` })) }),
    'TOOLS_TOO_MANY',
  );
  await rejectsWith(conn.configure({ knowledge: [] }), 'UNKNOWN_FIELD');
  await rejectsWith(conn.configure({ outputSampleRate: 44100 }), 'INVALID_OUTPUT_SAMPLE_RATE');
  await rejectsWith(conn.configure({ wakePolicy: 'always' }), 'INVALID_WAKE_POLICY');
  await rejectsWith(conn.configure({ instructions: 123 }), 'INVALID_INSTRUCTIONS');
  await rejectsWith(conn.configure({ tools: 'nope' }), 'INVALID_TOOLS');
  await rejectsWith(conn.configure({ timeoutMs: -1 }), 'INVALID_TIMEOUT');

  await delay(40);
  assert.equal(mock.received('session.update').length, 0, 'no session.update may be sent for invalid input');
  assert.equal(mock.received('media.configure').length, 0, 'no media.configure may be sent for invalid input');
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0);

  // exact boundaries are accepted: 16000 Unicode chars (including astral emoji, 32000 UTF-16 units) and 128 tools
  const tools128 = Array.from({ length: 128 }, (_, i) => ({ type: 'function', name: `t${i}` }));
  const emojiInstructions = '😀'.repeat(16000);
  assert.equal(emojiInstructions.length, 32000);
  const res = await conn.configure({ instructions: emojiInstructions, tools: tools128, outputSampleRate: 24000 });
  assert.equal(res.updatedSession, true);
  assert.equal(res.sessionUpdated.tools.length, 128);
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.outputSampleRate, 24000);

  const updates = mock.received('session.update');
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.keys(updates[0].frame.session).sort(), ['instructions', 'tools']);
  assert.equal(Array.from(updates[0].frame.session.instructions).length, 16000);
  assert.equal(updates[0].frame.session.tools.length, 128);
  const media = mock.received('media.configure')[0].frame;
  assert.deepEqual(media, {
    action: 'media.configure',
    profile: 'standard',
    output_audio: { format: 'pcm16', sample_rate: 24000 },
    input_audio: { format: 'pcm16' },
    playback: 'client',
  });
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0);
});

test('configure sends only verified fields; wake_policy speech drives paused/resumed state', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  const persona = { name: '小莫', aliases: ['莫莫'], prompt: '你是小莫。' };
  const scenario = { preset: 'normal', description: '日常对话' };
  const res = await conn.configure({
    persona,
    instructions: '请用简洁的中文回答。',
    tools: [ECHO_TOOL],
    scenario,
    replyLanguage: 'zh',
    idleTimeoutS: 30,
    wakePolicy: 'speech',
    outputSampleRate: 24000,
  });
  const update = mock.received('session.update')[0].frame;
  assert.deepEqual(update, {
    action: 'session.update',
    session: {
      persona,
      instructions: '请用简洁的中文回答。',
      tools: [ECHO_TOOL],
      scenario,
      reply_language: 'zh',
      idle_timeout_s: 30,
      wake_policy: { type: 'speech' },
    },
  });
  assert.deepEqual(Object.keys(update.session).sort(), [
    'idle_timeout_s',
    'instructions',
    'persona',
    'reply_language',
    'scenario',
    'tools',
    'wake_policy',
  ]);
  assert.equal(res.sessionUpdated.replyLanguage, 'zh');
  assert.deepEqual(res.sessionUpdated.tools, ['echo']);
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.state, 'paused');
  assert.deepEqual(rec.states(), ['connecting', 'attached', 'paused']);
  const paused = rec.payloads('session-paused')[0];
  assert.equal(paused.idleTimeoutS, 30);
  assert.equal(paused.reason, 'wait_for_speech');
  assert.deepEqual(paused.wakePolicy, { type: 'speech' });

  // server wakes the session again
  mock.injectResumed({ paused_ms: 62, reason: 'client' });
  const resumed = await rec.waitFor('session-resumed');
  assert.equal(resumed.pausedMs, 62);
  assert.equal(conn.state, 'attached');
  assert.equal(rec.states().at(-1), 'attached');

  // second configure while MOSS still considers itself paused: server sends session.resumed before the ack
  const res2 = await conn.configure({ replyLanguage: 'en' });
  assert.equal(res2.updatedSession, true);
  assert.equal(res2.sessionUpdated.replyLanguage, 'en');
  assert.equal(res2.media.outputSampleRate, 24000, 'omitted outputSampleRate keeps the last negotiated rate');
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('session-resumed'), 2);
  assert.equal(mock.received('media.configure')[1].frame.output_audio.sample_rate, 24000);
  const secondSession = mock.received('session.update')[1].frame.session;
  assert.deepEqual(secondSession, { reply_language: 'en' });
});

test('configure with no session fields still negotiates media; media-only call sends no session.update', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  const res = await conn.configure({ outputSampleRate: 16000 });
  assert.equal(res.updatedSession, false);
  assert.equal(res.sessionUpdated, undefined);
  assert.equal(mock.received('session.update').length, 0);
  assert.equal(mock.received('media.configure').length, 1);
  assert.equal(res.media.outputSampleRate, 16000);
  assert.equal(conn.outputSampleRate, 16000);
  // numeric outputSampleRate echoes 48000 when requested
  const res2 = await conn.configure({ outputSampleRate: 48000, instructions: '短' });
  assert.equal(res2.media.outputSampleRate, 48000);
  assert.equal(res2.media.inputSampleRate, 16000);
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0);
});

test('concurrent configure / verifyVoice calls are serialized on the control channel', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionUpdated: 12, mediaConfigured: 12 } });
  await conn.connect();
  const [r1, r2, v] = await Promise.all([
    conn.configure({ replyLanguage: 'zh' }),
    conn.configure({ replyLanguage: 'en' }),
    conn.verifyVoice('xiaomo'),
  ]);
  assert.equal(r1.sessionUpdated.replyLanguage, 'zh');
  assert.equal(r2.sessionUpdated.replyLanguage, 'en');
  assert.equal(v.ok, true);
  const order = mock.state.events
    .filter((e) => e.dir === 'recv' && e.connId === 1 && ['session.update', 'media.configure', 'change_voice'].includes(e.action))
    .map((e) => e.action);
  assert.deepEqual(order, ['session.update', 'media.configure', 'session.update', 'media.configure', 'change_voice']);
  assert.equal(rec.count('error'), 0);
});

test('configure without an attached session rejects with not_attached', async (t) => {
  const { conn } = await setup(t);
  await assert.rejects(conn.configure({ instructions: 'x' }), (err) => err instanceof MossConnectionError && err.code === 'not_attached');
  await assert.rejects(conn.verifyVoice('xiaomo'), (err) => err instanceof MossConnectionError && err.code === 'not_attached');
});

// ---------------------------------------------------------------------------
// reconnect / session-changed / 429
// ---------------------------------------------------------------------------

test('abrupt drop -> automatic backoff reconnect reattaches with the original sessionId and emits reconnected', async (t) => {
  const { mock, conn, rec } = await setup(t, {}, { initialBackoffMs: 40, maxBackoffMs: 120 });
  const info = await conn.connect();
  assert.equal(info.sessionId, 'sess-A-0001');
  await conn.configure({ instructions: '短指令' });
  assert.equal(mock.received('session.update').length, 1);
  assert.equal(mock.received('media.configure').length, 1);

  const droppedAt = Date.now();
  assert.equal(mock.dropActive(), 1); // terminates the socket -> client observes 1006

  const err = await rec.waitFor('error', { pred: (e) => e.kind === 'network' && e.recoverable === true });
  assert.equal(err.closeCode, 1006);
  assert.ok(rec.states().includes('reconnecting'));

  const re = await rec.waitFor('reconnected', { timeout: 3000 });
  assert.deepEqual(re, { sessionId: 'sess-A-0001', sameSession: true });
  assert.equal(conn.state, 'attached');
  assert.equal(conn.sessionId, 'sess-A-0001');
  assert.ok(Date.now() - droppedAt >= 25, 'reconnect must be delayed by the backoff');
  assert.deepEqual(rec.states().slice(0, 4), ['connecting', 'attached', 'reconnecting', 'attached']);
  assert.equal(rec.count('reconnected'), 1);

  await eventually(() => mock.state.upgrades.length === 2 && mock.state.connections.length === 2);
  const attaches = mock.received('attach_session');
  assert.equal(attaches.length, 2);
  assert.equal(attaches[1].connId, 2);
  assert.deepEqual(attaches[1].frame, {
    action: 'attach_session',
    session_id: 'sess-A-0001',
    memory_scope: 'user',
    delegation: { type: 'client' },
  });

  // the connection layer must NOT replay configuration by itself
  assert.deepEqual(mock.state.connections[1].received.map((r) => r.action), ['attach_session']);
  await delay(50);
  assert.equal(mock.received('session.update').length, 1, 'no automatic session.update replay');
  assert.equal(mock.received('media.configure').length, 1, 'no automatic media.configure replay');

  // upper layer re-configures on 'reconnected' -> lands on the new socket
  const res = await conn.configure({ instructions: '重连后的指令' });
  assert.equal(res.updatedSession, true);
  assert.equal(mock.received('session.update').length, 2);
  assert.equal(mock.received('session.update')[1].connId, 2);
  assert.equal(mock.received('session.update')[1].frame.session.instructions, '重连后的指令');
});

test('reconnect to a rotated session emits session-changed, reconnected sameSession=false, then prefers the new id', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-old-0001' });
  await conn.connect();
  assert.equal(conn.sessionId, 'sess-old-0001');

  mock.expireSession('sess-new-0002');
  mock.dropActive();
  const changed = await rec.waitFor('session-changed', { timeout: 3000 });
  assert.deepEqual(changed, { requested: 'sess-old-0001', actual: 'sess-new-0002' });
  const re = await rec.waitFor('reconnected');
  assert.deepEqual(re, { sessionId: 'sess-new-0002', sameSession: false });
  assert.equal(conn.sessionId, 'sess-new-0002');
  assert.equal(conn.state, 'attached');
  const attaches = mock.received('attach_session');
  assert.equal(attaches.length, 2);
  assert.equal(attaches[1].frame.session_id, 'sess-old-0001');

  // the next reconnect carries the new actual session id
  const mark = rec.events.length;
  mock.dropActive();
  const re2 = await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.deepEqual(re2, { sessionId: 'sess-new-0002', sameSession: true });
  await eventually(() => mock.received('attach_session').length === 3);
  assert.equal(mock.received('attach_session')[2].frame.session_id, 'sess-new-0002');
  assert.equal(rec.count('session-changed'), 1);
});

test('session-expired error frame triggers a fresh-session reconnect and reports session-changed', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-exp-old', pushSessionUpdatedOnReattach: false });
  await conn.connect();
  assert.equal(conn.sessionId, 'sess-exp-old');
  mock.injectFrame('error', { type: 'error', error: { code: 'session_expired', message: 'session expired' } });
  const expired = await rec.waitFor('error', { pred: (e) => e.kind === 'session-expired', timeout: 2000 });
  assert.equal(expired.code, 'session_expired');
  assert.equal(expired.recoverable, true);
  const changed = await rec.waitFor('session-changed', { timeout: 3000 });
  const attaches = mock.received('attach_session');
  assert.equal(attaches.length, 2);
  assert.equal(attaches[1].frame.session_id, null, 'a fresh session is requested after expiry');
  assert.equal(changed.requested, 'sess-exp-old');
  assert.notEqual(changed.actual, 'sess-exp-old');
  const re = await rec.waitFor('reconnected');
  assert.deepEqual(re, { sessionId: changed.actual, sameSession: false });
  assert.equal(conn.sessionId, changed.actual);
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('fatal'), 0);
  // the new session is usable
  const res = await conn.configure({ replyLanguage: 'zh' });
  assert.equal(res.updatedSession, true);
});

test('HTTP 429 upgrade rejections are retried with capped exponential backoff and emit rate-limited', async (t) => {
  const { mock, conn, rec } = await setup(t, { rateLimitFirstN: 2 }, { initialBackoffMs: 30, maxRateLimitBackoffMs: 50, maxBackoffMs: 50 });
  const info = await conn.connect();
  assert.equal(info.sessionId, 'sess-A-0001');
  assert.deepEqual(mock.state.upgrades.map((u) => u.status), [429, 429, 101]);
  const limited = rec.payloads('rate-limited');
  assert.equal(limited.length, 2);
  assert.equal(limited[0].status, 429);
  assert.equal(limited[0].code, 'concurrency_limit_exceeded');
  assert.equal(limited[0].attempt, 1);
  assert.equal(limited[0].delayMs, 30);
  assert.equal(limited[1].attempt, 2);
  assert.equal(limited[1].delayMs, 50, '30 * 2 capped at maxRateLimitBackoffMs=50');
  assert.equal(limited[0].maxDelayMs, 50);
  assert.ok(rec.states().includes('reconnecting'));
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0, 'rate limiting is not an error event');
  assert.equal(rec.count('reconnected'), 0, 'first successful attach is not a reconnect');
  assert.equal(mock.received('attach_session').length, 1);
});

// ---------------------------------------------------------------------------
// append
// ---------------------------------------------------------------------------

test('sendAppend resolves on send; kind mapping, acks, final frames and idempotent resend', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  const dlg = mock.injectDelegation({ delegation: { id: 'dlg_append_1' } });
  const dId = dlg.delegation.id;

  // thinking in_progress -> session.thinking.append
  await conn.sendAppend({ kind: 'thinking', delegationId: dId, eventId: 'evt-1', content: '进度一：已开始。', status: 'in_progress' });
  const ack1 = await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-1' });
  assert.equal(ack1.eventId, 'evt-1');
  assert.equal(ack1.action, 'session.thinking.appended');
  assert.equal(ack1.delegationId, dId);
  assert.deepEqual(mock.received('session.thinking.append')[0].frame, {
    action: 'session.thinking.append',
    event_id: 'evt-1',
    delegation_id: dId,
    content: '进度一：已开始。',
    status: 'in_progress',
  });

  // spoken:true on a thinking request goes through commentary
  await conn.sendAppend({ kind: 'thinking', spoken: true, delegationId: dId, eventId: 'evt-2', content: '进度二：马上就好。', status: 'in_progress' });
  const ack2 = await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-2' });
  assert.equal(ack2.action, 'session.commentary.appended');
  assert.equal(mock.received('session.thinking.append').length, 1);
  assert.equal(mock.received('session.commentary.append').length, 1);
  assert.equal(mock.received('session.commentary.append')[0].frame.action, 'session.commentary.append');

  // kind 'commentary' -> commentary
  await conn.sendAppend({ kind: 'commentary', delegationId: dId, eventId: 'evt-3', content: '进度三', status: 'in_progress' });
  await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-3' });

  // sendFinal -> commentary completed
  await conn.sendFinal({ delegationId: dId, eventId: 'evt-4', content: '任务完成：二加三等于五。', status: 'completed' });
  const ack4 = await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-4' });
  assert.equal(ack4.action, 'session.commentary.appended');
  assert.deepEqual(mock.received('session.commentary.append').at(-1).frame, {
    action: 'session.commentary.append',
    event_id: 'evt-4',
    delegation_id: dId,
    content: '任务完成：二加三等于五。',
    status: 'completed',
  });

  // same event_id resent -> server acks again -> append-acked again
  const markAfterFinal = rec.events.length;
  await conn.sendFinal({ delegationId: dId, eventId: 'evt-4', content: '任务完成：二加三等于五。', status: 'completed' });
  await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-4', after: markAfterFinal });
  assert.equal(rec.count('append-acked'), 5);

  // a new event_id after the terminal state is rejected with delegation_terminal
  const rejectedP = rec.waitFor('append-rejected', { pred: (a) => a.eventId === 'evt-5' });
  await conn.sendAppend({ kind: 'commentary', delegationId: dId, eventId: 'evt-5', content: '迟到的进度', status: 'in_progress' });
  const rejected = await rejectedP;
  assert.equal(rejected.code, 'delegation_terminal');
  assert.equal(rejected.eventId, 'evt-5');

  // kind 'final' and status 'failed' also work on a fresh delegation
  const dlg2 = mock.injectDelegation({ delegation: { id: 'dlg_append_2' } });
  await conn.sendAppend({ kind: 'final', delegationId: dlg2.delegation.id, eventId: 'evt-6', content: '任务执行失败。', status: 'failed' });
  const ack6 = await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-6' });
  assert.equal(ack6.action, 'session.commentary.appended');
  assert.equal(mock.received('session.commentary.append').at(-1).frame.status, 'failed');
  assert.equal(rec.count('append-timeout'), 0);
});

test('append ack timeout emits append-timeout once and the connection never auto-resends', async (t) => {
  const { mock, conn, rec } = await setup(t, {}, { appendAckTimeoutMs: 90 });
  await conn.connect();
  mock.queueAppendBehavior({ mode: 'drop' });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_t', eventId: 'evt-timeout', content: '没有回执的进度', status: 'in_progress' });
  await eventually(() => mock.received('session.thinking.append').length === 1);

  const timeout = await rec.waitFor('append-timeout', { timeout: 1500 });
  assert.equal(timeout.eventId, 'evt-timeout');
  assert.equal(timeout.delegationId, 'dlg_t');
  assert.equal(timeout.kind, 'thinking');
  assert.equal(timeout.action, 'session.thinking.append');

  await delay(200);
  assert.equal(mock.received('session.thinking.append').length, 1, 'connection layer must not resend (Outbox owns retries)');
  assert.equal(rec.count('append-timeout'), 1);
  assert.equal(rec.count('append-rejected'), 0);
  assert.equal(rec.count('append-acked'), 0);
  assert.equal(conn.state, 'attached');

  // a later event works on the same connection
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_t', eventId: 'evt-next', content: '新的进度', status: 'in_progress' });
  await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-next' });
});

test('append rejections: local content validation, server error client_event_id -> append-rejected; offline sends reject without failure events', async (t) => {
  const { mock, conn, rec } = await setup(t);
  // offline: reject (so the Outbox retains the frame); emit no append-* failure event
  await assert.rejects(
    conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_x', eventId: 'evt-offline', content: '离线', status: 'in_progress' }),
    (err) => err instanceof MossConnectionError && err.code === 'not_connected',
  );
  await assert.rejects(conn.sendFinal({ delegationId: 'dlg_x', eventId: 'evt-offline2', content: '离线', status: 'completed' }), (err) => err.code === 'not_connected');
  await delay(30);
  assert.equal(rec.count('append-timeout'), 0);
  assert.equal(rec.count('append-rejected'), 0);
  assert.equal(rec.count('append-acked'), 0);
  assert.equal(mock.received('session.thinking.append').length, 0);

  await conn.connect();

  // local validation: empty / >2000 Unicode chars reject BEFORE anything reaches the wire
  const beforeLocal = {
    thinking: mock.received('session.thinking.append').length,
    commentary: mock.received('session.commentary.append').length,
    rejected: rec.count('append-rejected'),
    timeout: rec.count('append-timeout'),
  };
  await assert.rejects(
    conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_x', eventId: 'evt-empty', content: '', status: 'in_progress' }),
    (err) => err instanceof MossValidationError && err.code === 'EMPTY_CONTENT' && err.field === 'content',
  );
  await assert.rejects(
    conn.sendAppend({ kind: 'commentary', delegationId: 'dlg_x', eventId: 'evt-long', content: '啊'.repeat(2001), status: 'in_progress' }),
    (err) => err instanceof MossValidationError && err.code === 'CONTENT_TOO_LONG' && err.field === 'content',
  );
  await assert.rejects(
    conn.sendFinal({ delegationId: 'dlg_x', eventId: 'evt-long-emoji', content: '😀'.repeat(2001), status: 'completed' }),
    (err) => err instanceof MossValidationError && err.code === 'CONTENT_TOO_LONG',
  );
  await assert.rejects(
    conn.sendFinal({ delegationId: 'dlg_x', eventId: '', content: 'x', status: 'completed' }),
    (err) => err instanceof MossValidationError && err.code === 'INVALID_EVENT_ID',
  );
  await assert.rejects(conn.sendAppend(null), (err) => err instanceof MossValidationError && err.code === 'INVALID_APPEND_REQUEST');
  await assert.rejects(conn.sendFinal(undefined), (err) => err instanceof MossValidationError && err.code === 'INVALID_APPEND_REQUEST');
  await assert.rejects(
    conn.sendAppend({ kind: 'bogus', delegationId: 'dlg_x', eventId: 'evt-kind', content: 'x', status: 'in_progress' }),
    (err) => err instanceof MossValidationError && err.code === 'INVALID_APPEND_KIND',
  );
  await delay(40);
  assert.equal(mock.received('session.thinking.append').length, beforeLocal.thinking, 'invalid append must not be sent');
  assert.equal(mock.received('session.commentary.append').length, beforeLocal.commentary, 'invalid append must not be sent');
  assert.equal(rec.count('append-rejected'), beforeLocal.rejected, 'local validation emits no append-rejected');
  assert.equal(rec.count('append-timeout'), beforeLocal.timeout);

  // server-side rejection behaviour configured by the test
  mock.queueAppendBehavior({ mode: 'reject', code: 'delegation_terminal' });
  const forcedP = rec.waitFor('append-rejected', { pred: (a) => a.eventId === 'evt-forced' });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_x', eventId: 'evt-forced', content: '任意内容', status: 'in_progress' });
  assert.equal((await forcedP).code, 'delegation_terminal');

  // 2000 Unicode chars (including multi-byte CJK) is accepted and acked
  await conn.sendAppend({ kind: 'commentary', delegationId: 'dlg_x', eventId: 'evt-max', content: '好'.repeat(2000), status: 'completed' });
  const ackMax = await rec.waitFor('append-acked', { pred: (a) => a.eventId === 'evt-max' });
  assert.equal(ackMax.action, 'session.commentary.appended');

  // after explicit close, sends reject with code 'closed' and no failure events are emitted
  await conn.close();
  const before = { timeout: rec.count('append-timeout'), rejected: rec.count('append-rejected'), acked: rec.count('append-acked') };
  await assert.rejects(
    conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_x', eventId: 'evt-after-close', content: '关闭后', status: 'in_progress' }),
    (err) => err instanceof MossConnectionError && err.code === 'closed',
  );
  await delay(60);
  assert.deepEqual(
    { timeout: rec.count('append-timeout'), rejected: rec.count('append-rejected'), acked: rec.count('append-acked') },
    before,
  );
});

test('P0-1: a server error carrying client_event_id settles only append-rejected (no call-level error); errors without client_event_id still emit error', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  assert.equal(rec.count('error'), 0);

  // Every append-rejection code a real server answers with a matching client_event_id is a
  // per-frame delivery outcome only: append-rejected carries code/message, no 'error' event.
  const cases = [
    ['evt-rej-terminal', 'delegation_terminal'],
    ['evt-rej-unknown', 'unknown_delegation_id'],
    ['evt-rej-long', 'content_too_long'],
    ['evt-rej-invalid', 'invalid_content'],
  ];
  for (const [eventId, code] of cases) {
    mock.queueAppendBehavior({ mode: 'reject', code });
    const rejectedP = rec.waitFor('append-rejected', { pred: (a) => a.eventId === eventId });
    await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_rejected', eventId, content: '任意内容', status: 'in_progress' });
    const rejected = await rejectedP;
    assert.equal(rejected.code, code);
    assert.equal(rejected.eventId, eventId);
  }
  await delay(40);
  assert.equal(rec.count('append-rejected'), cases.length);
  assert.equal(rec.count('error'), 0, 'rejected appends must never be promoted to a call-level error');
  assert.equal(rec.count('fatal'), 0);
  assert.equal(rec.count('append-acked'), 0);
  assert.equal(conn.state, 'attached');

  // An error frame WITHOUT client_event_id (unknown_call_id, session.update, control failures)
  // still goes through emitError -> 'error'.
  mock.injectFrame('error', { type: 'error', error: { code: 'unknown_call_id', message: 'request could not be accepted' } });
  const err = await rec.waitFor('error', { pred: (e) => e.code === 'unknown_call_id' });
  assert.equal(err.kind, 'server');
  assert.equal(err.message, 'request could not be accepted');
  assert.equal(rec.count('error'), 1);
  assert.equal(conn.state, 'attached');

  // An injected error frame WITH client_event_id is routed to append-rejected only as well.
  const injectedP = rec.waitFor('append-rejected', { pred: (a) => a.eventId === 'evt-injected-terminal' });
  mock.injectFrame('error', {
    type: 'error',
    error: { code: 'delegation_terminal', message: 'request could not be accepted', client_event_id: 'evt-injected-terminal' },
  });
  assert.equal((await injectedP).code, 'delegation_terminal');
  await delay(40);
  assert.equal(rec.count('error'), 1, 'client_event_id errors never emit error');
});

test('P1-1: waitPendingAppendsSettled resolves immediately when idle, waits for a delayed ack/reject, and times out bounded for an unacked frame', async (t) => {
  const { mock, conn, rec } = await setup(t, {}, { appendAckTimeoutMs: 200 });
  await conn.connect();
  assert.equal(await conn.waitPendingAppendsSettled(50), true, 'nothing pending resolves immediately');

  // Ack delayed by 80ms: the waiter resolves true only after it arrives.
  mock.queueAppendBehavior({ mode: 'ack', delayMs: 80 });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_wait', eventId: 'evt-wait-ack', content: '稍后回执', status: 'in_progress' });
  const ackStart = Date.now();
  assert.equal(await conn.waitPendingAppendsSettled(1000), true);
  assert.ok(Date.now() - ackStart >= 40, 'waited for the delayed ack');
  assert.equal(rec.count('append-acked'), 1);

  // No ack at all: the bounded wait returns false, and the frame's own ack timeout later removes it.
  mock.queueAppendBehavior({ mode: 'drop' });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_wait', eventId: 'evt-wait-drop', content: '不会回执', status: 'in_progress' });
  const dropStart = Date.now();
  assert.equal(await conn.waitPendingAppendsSettled(60), false);
  const elapsed = Date.now() - dropStart;
  assert.ok(elapsed >= 40 && elapsed < 800, `bounded wait (${elapsed}ms)`);
  await rec.waitFor('append-timeout', { pred: (a) => a.eventId === 'evt-wait-drop', timeout: 1500 });

  // A rejection settles the waiter too.
  mock.queueAppendBehavior({ mode: 'reject', code: 'delegation_terminal', delayMs: 40 });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_wait', eventId: 'evt-wait-rej', content: '稍后拒绝', status: 'in_progress' });
  const rejStart = Date.now();
  assert.equal(await conn.waitPendingAppendsSettled(1000), true);
  assert.ok(Date.now() - rejStart >= 20, 'waited for the delayed rejection');
  assert.equal(rec.count('append-rejected'), 1);
  assert.equal(rec.count('error'), 0, 'the rejection stays append-rejected only');
});

// ---------------------------------------------------------------------------
// function tools
// ---------------------------------------------------------------------------

test('function-call events are deduplicated by call_id across arguments.done and response.done', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  mock.injectFunctionCall({ callId: 'call_dedupe', name: 'echo', arguments: '{"text":"hi"}', withResponseDone: true });
  const first = await rec.waitFor('function-call', { pred: (c) => c.callId === 'call_dedupe' });
  assert.equal(first.name, 'echo');
  assert.equal(first.arguments, '{"text":"hi"}');
  assert.equal(first.responseId, 'run-mock-1');
  assert.equal(first.itemId, 'item_call_dedupe');

  // duplicate arguments.done + duplicate function_call entry in response.done: still only one event
  mock.injectFrame('response.function_call_arguments.done', {
    call_id: 'call_dedupe',
    name: 'echo',
    arguments: '{"text":"hi"}',
    output_index: 0,
    response_id: 'run-mock-1',
    item_id: 'item_call_dedupe',
  });
  mock.injectFrame('response.done', {
    status: 'completed',
    response: {
      id: 'run-mock-1',
      output: [{ type: 'function_call', name: 'echo', call_id: 'call_dedupe', status: 'completed', arguments: '{"text":"hi"}' }],
    },
  });
  await delay(50);
  assert.equal(rec.count('function-call'), 1);

  // a call_id seen only inside response.done is still emitted once
  mock.injectFrame('response.done', {
    status: 'completed',
    response: {
      id: 'run-mock-2',
      output: [{ type: 'function_call', name: 'lookup', call_id: 'call_from_done', status: 'completed', arguments: '{}' }],
    },
  });
  const second = await rec.waitFor('function-call', { pred: (c) => c.callId === 'call_from_done' });
  assert.equal(second.name, 'lookup');
  assert.equal(second.arguments, '{}');
  assert.equal(second.responseId, 'run-mock-2');
  // repeat arguments.done for that id -> no second event
  mock.injectFrame('response.function_call_arguments.done', { call_id: 'call_from_done', name: 'lookup', arguments: '{}' });
  await delay(30);
  assert.equal(rec.count('function-call'), 2);
});

test('submitToolResult waits for the matching function_call_output echo before response.create', async (t) => {
  const { mock, conn, rec } = await setup(t, {
    echoFunctionCallOnItemCreate: true, // trap: echo a function_call item with the same call_id first
    delays: { itemCreated: 140 },
  });
  await conn.connect();
  mock.injectFunctionCall({ callId: 'call_echo_1', name: 'echo', arguments: '{"text":"你好世界"}', withResponseDone: true });
  await rec.waitFor('function-call', { pred: (c) => c.callId === 'call_echo_1' });

  const outcomePromise = conn.submitToolResult('call_echo_1', '{"ok":true,"echo":"你好世界","source":"mock"}');
  await eventually(() => mock.received('conversation.item.create').length === 1);
  const itemFrame = mock.received('conversation.item.create')[0].frame;
  assert.deepEqual(itemFrame, {
    action: 'conversation.item.create',
    item: { type: 'function_call_output', call_id: 'call_echo_1', output: '{"ok":true,"echo":"你好世界","source":"mock"}' },
  });

  // the trap echo (type function_call, same call_id) is sent immediately
  await eventually(() => mock.sent('conversation.item.created').some((e) => e.frame.data?.item?.type === 'function_call'));
  const wrongEcho = mock.sent('conversation.item.created').find((e) => e.frame.data?.item?.type === 'function_call');
  assert.equal(wrongEcho.frame.data.item.call_id, 'call_echo_1');

  // still inside the gap before the real function_call_output echo: no response.create may have been sent
  await delay(60);
  const outputEchoSoFar = mock.sent('conversation.item.created').filter((e) => e.frame.data?.item?.type === 'function_call_output');
  if (outputEchoSoFar.length === 0) {
    assert.equal(mock.received('response.create').length, 0, 'must not send response.create on the function_call echo');
  }

  const outcome = await outcomePromise;
  assert.deepEqual(outcome, { ok: true, callId: 'call_echo_1' });
  await eventually(() => mock.received('response.create').length === 1);
  const creates = mock.received('response.create');
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].frame, { action: 'response.create', response: { call_ids: ['call_echo_1'] } });
  const outputEcho = mock.sent('conversation.item.created').find((e) => e.frame.data?.item?.type === 'function_call_output');
  assert.equal(outputEcho.frame.data.item.call_id, 'call_echo_1');
  assert.ok(wrongEcho.seq < outputEcho.seq, 'the function_call trap echo precedes the function_call_output echo');
  assert.ok(creates[0].seq > outputEcho.seq, 'response.create must be received after the function_call_output echo was sent');
  assert.equal(rec.count('error'), 0);
  assert.equal(rec.count('tool-output-created'), 1);
});

test('submitToolResult rejects offline and returns not-connected without sending anything', async (t) => {
  const { mock, conn } = await setup(t);
  const outcome = await conn.submitToolResult('call_offline', '{}');
  assert.deepEqual(outcome, { ok: false, callId: 'call_offline', reason: 'not-connected' });
  assert.equal(mock.received('conversation.item.create').length, 0);
  assert.equal(mock.received('response.create').length, 0);
  assert.equal(conn.sendFunctionOutput('', 'x'), false);
  assert.equal(conn.sendResponseCreate(['call_offline']), false);
});

// ---------------------------------------------------------------------------
// audio / playback
// ---------------------------------------------------------------------------

test('downstream audio pairs with response.audio.context; receipts use probe shapes; upstream frames are raw or tagged-v1', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-audio-0001' });
  await conn.connect();
  await conn.configure({ instructions: '音频测试', outputSampleRate: 24000 });
  assert.equal(conn.outputSampleRate, 24000);

  // context first, then binary
  const pcm1 = Buffer.alloc(480);
  for (let i = 0; i < 240; i += 1) pcm1.writeInt16LE(i % 2 ? 100 : -100, i * 2);
  mock.injectAudio({ chunkId: '1', runId: 'run-a', turnId: '3', durationMs: 100, pcm: pcm1 });
  const a1 = await rec.waitFor('audio', { pred: (a) => a.chunkId === '1' });
  assert.equal(a1.sampleRate, 24000);
  assert.equal(Buffer.isBuffer(a1.data), true);
  assert.deepEqual(a1.data, pcm1);
  assert.equal(a1.runId, 'run-a');
  assert.equal(a1.turnId, '3');
  assert.equal(a1.durationMs, 100);
  const ctx = rec.payloads('audio-context')[0];
  assert.equal(ctx.chunkId, '1');
  assert.equal(ctx.runId, 'run-a');
  assert.equal(ctx.turnId, '3');
  assert.equal(ctx.durationMs, 100);

  // playback.chunk.completed {chunk_id, run_id, turn_id} — run/turn resolved from the context
  assert.equal(conn.sendPlaybackCompleted('1'), true);
  await eventually(() => mock.received('playback.chunk.completed').length === 1);
  assert.deepEqual(mock.received('playback.chunk.completed')[0].frame, {
    action: 'playback.chunk.completed',
    chunk_id: '1',
    run_id: 'run-a',
    turn_id: '3',
  });

  // playback.completed {run_id, turn_id}
  assert.equal(conn.sendPlaybackRunCompleted('run-a'), true);
  await eventually(() => mock.received('playback.completed').length === 1);
  assert.deepEqual(mock.received('playback.completed')[0].frame, { action: 'playback.completed', run_id: 'run-a', turn_id: '3' });

  // playback.stopped helper
  assert.equal(conn.sendPlaybackStopped('run-a', { playedAudioMs: 120, reason: 'interrupted' }), true);
  await eventually(() => mock.received('playback.stopped').length === 1);
  assert.deepEqual(mock.received('playback.stopped')[0].frame, {
    action: 'playback.stopped',
    run_id: 'run-a',
    played_audio_ms: 120,
    reason: 'interrupted',
    turn_id: '3',
  });

  // a binary frame without a preceding context simply has no correlation fields
  mock.injectBinary(Buffer.alloc(960, 7));
  const a2 = await rec.waitFor('audio', { pred: (a) => a.data.length === 960 });
  assert.equal(a2.sampleRate, 24000);
  assert.equal(a2.chunkId, undefined);
  assert.equal(a2.runId, undefined);
  assert.equal(rec.payloads('audio').length, 2);

  // response.audio.done / stop events
  mock.injectFrame('response.audio.done', { run_id: 'run-a', turn_id: '3' });
  mock.injectFrame('response.audio.stop', { run_id: 'run-a', turn_id: '3', reason: 'user_interrupted' });
  const done = await rec.waitFor('audio-done');
  assert.equal(done.runId, 'run-a');
  const stop = await rec.waitFor('audio-stop');
  assert.equal(stop.reason, 'user_interrupted');

  // upstream audio: raw PCM16 by default (no tag byte, no media.mode sent)
  const frame = Buffer.alloc(640);
  frame.writeInt16LE(1234, 0);
  assert.equal(conn.sendAudioFrame(frame), true);
  await eventually(() => mock.state.connections[0].binaries.length === 1);
  let binary = mock.state.connections[0].binaries[0];
  assert.equal(binary.tagged, false);
  assert.equal(binary.bytes, 640);
  assert.equal(binary.firstByte, frame[0]);
  assert.deepEqual(binary.pcm, frame);
  assert.equal(mock.received('media.mode').length, 0);

  // tagged mode: prefix 0x00 + media.mode {binary_protocol:'tagged-v1'}
  conn.setTaggedMode(true);
  await eventually(() => mock.received('media.mode').some((e) => e.frame.binary_protocol === 'tagged-v1'));
  assert.equal(conn.sendAudioFrame(frame), true);
  await eventually(() => mock.state.connections[0].binaries.length === 2);
  binary = mock.state.connections[0].binaries[1];
  assert.equal(binary.tagged, true);
  assert.equal(binary.bytes, 641);
  assert.equal(binary.firstByte, 0);
  assert.deepEqual(binary.pcm, frame);
  assert.equal(rec.count('error'), 0);
});

// ---------------------------------------------------------------------------
// close / dispose
// ---------------------------------------------------------------------------

test('close() sends session.close, waits for session.closed (usage), then closes WS 1000 and never reconnects', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionClosed: 20 } }, { initialBackoffMs: 30 });
  await conn.connect();
  assert.equal(conn.state, 'attached');

  const closeP = conn.close();
  assert.equal(conn.close(), closeP, 'close() is idempotent');
  const result = await closeP;

  const closes = mock.received('session.close');
  assert.equal(closes.length, 1);
  assert.equal(closes[0].connId, 1);
  assert.deepEqual(closes[0].frame, { action: 'session.close' });
  assert.equal(result.graceful, true);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.forced, false);
  assert.equal(typeof result.usage.audio_duration_ms, 'number');
  assert.equal(result.usage.video_duration_ms, 0);
  assert.equal(result.usage.web_search_count, 0);
  assert.equal(result.wsCloseCode, 1000);

  await eventually(() => mock.state.connections[0].closed);
  assert.equal(mock.state.connections[0].closeCode, 1000);
  assert.equal(mock.state.connections[0].closeReason, '');

  assert.equal(conn.state, 'closed');
  assert.equal(rec.states().at(-1), 'closed');
  assert.equal(rec.count('session-closed'), 1);
  assert.equal(rec.last('session-closed').usage.audio_duration_ms, result.usage.audio_duration_ms);
  assert.deepEqual(conn.lastUsage, result.usage);

  // no reconnect after explicit close
  await delay(150);
  assert.equal(mock.state.upgrades.length, 1);
  assert.equal(mock.state.connections.length, 1);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(rec.count('fatal'), 0);

  // post-close operations are refused without emitting failure events
  await assert.rejects(conn.sendAppend({ kind: 'thinking', delegationId: 'dlg', eventId: 'evt-after-close', content: 'x', status: 'in_progress' }), (err) => err.code === 'closed');
  await assert.rejects(conn.sendFinal({ delegationId: 'dlg', eventId: 'evt-after-close-2', content: 'x', status: 'completed' }), (err) => err.code === 'closed');
  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.code === 'closed');
  await assert.rejects(conn.configure({ instructions: 'x' }), (err) => err.code === 'closed');
  assert.equal(conn.sendAudioFrame(Buffer.alloc(640)), false);
  assert.equal(conn.sendDelegationCancel('dlg'), false);
  assert.equal(conn.sendPlaybackCompleted('1'), false);
  assert.equal(rec.count('append-timeout'), 0);
  assert.equal(rec.count('append-rejected'), 0);
});

test('close() force-terminates after closeTimeoutMs when session.closed never arrives', async (t) => {
  const { mock, conn, rec } = await setup(t, { suppressSessionClosed: true }, { closeTimeoutMs: 140, initialBackoffMs: 30 });
  await conn.connect();
  const started = Date.now();
  const result = await conn.close();
  const elapsed = Date.now() - started;
  assert.equal(result.graceful, false);
  assert.equal(result.sessionClosed, false);
  assert.equal(result.forced, true);
  assert.equal(result.usage, undefined);
  assert.ok(elapsed >= 110, `close() must wait for the budget (elapsed ${elapsed}ms)`);
  assert.ok(elapsed < 1500, `close() must not hang (elapsed ${elapsed}ms)`);
  assert.equal(conn.state, 'closed');
  assert.equal(mock.received('session.close').length, 1);
  await eventually(() => mock.state.connections[0].closed);
  assert.equal(rec.count('fatal'), 0);
  await delay(100);
  assert.equal(mock.state.upgrades.length, 1, 'explicit close must not reconnect');
  assert.equal(mock.state.connections.length, 1);
});

test('close() while a configure round-trip is pending rejects that call cleanly and still closes', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { mediaConfigured: 5000 } }, { closeTimeoutMs: 500 });
  await conn.connect();
  const configureP = conn.configure({ instructions: '挂起' });
  configureP.catch(() => {});
  await eventually(() => mock.received('media.configure').length === 1);
  const result = await conn.close();
  await assert.rejects(configureP, (err) => err instanceof MossConnectionError && err.code === 'closed');
  assert.equal(result.sessionClosed, true);
  assert.equal(conn.state, 'closed');
  assert.equal(rec.count('fatal'), 0);
});

test('dispose() closes and removes every listener', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  const result = await conn.dispose();
  assert.equal(result.sessionClosed, true);
  assert.equal(conn.state, 'closed');
  assert.equal(conn.listenerCount('audio'), 0);
  assert.equal(conn.listenerCount('append-acked'), 0);
  assert.equal(conn.listenerCount('error'), 0);
  assert.equal(rec.count('fatal'), 0);
  // second dispose/close is a no-op returning the same result
  const again = await conn.close();
  assert.equal(again.sessionClosed, true);
  assert.equal(mock.received('session.close').length, 1);
});

// ---------------------------------------------------------------------------
// heartbeat / Pong parking
// ---------------------------------------------------------------------------

test('no WS Pong -> server closes 1001 parked -> client classifies network error and reconnects', async (t) => {
  const mock = await startMockMoss({ port: 0, sessionId: 'sess-pong-0001', pingIntervalMs: 40, parkAfterMissedPings: 2, parkDelayMs: 5 });
  const conn = makeConn(mock, { autoPong: false, initialBackoffMs: 60, maxBackoffMs: 140 });
  const rec = createRecorder(conn);
  track(t, mock, conn);
  await conn.connect();

  const parkedErr = await rec.waitFor('error', { pred: (e) => e.code === 'parked', timeout: 2500 });
  assert.equal(parkedErr.kind, 'network');
  assert.equal(parkedErr.closeCode, 1001);
  assert.equal(parkedErr.closeReason, 'parked');
  assert.equal(parkedErr.recoverable, true);
  assert.equal(parkedErr.message, 'WebSocket closed (1001 parked)');
  await eventually(() => mock.state.connections[0].closed);
  assert.equal(mock.state.connections[0].closeCode, 1001);
  assert.equal(mock.state.connections[0].closeReason, 'parked');
  assert.ok(mock.state.connections[0].missedPings >= 2, 'server closed because 2 Pings went unanswered');
  assert.ok(rec.states().includes('reconnecting'));
  assert.equal(rec.count('fatal'), 0);

  // let the reconnected socket stay up (otherwise it would be parked again)
  mock.setParkOnMissingPong(false);
  const re = await rec.waitFor('reconnected', { timeout: 3000 });
  assert.deepEqual(re, { sessionId: 'sess-pong-0001', sameSession: true });
  assert.equal(conn.state, 'attached');
  await delay(200); // several more Ping ticks on connection #2
  assert.equal(mock.state.upgrades.length, 2);
  assert.equal(mock.state.connections.length, 2);
  assert.equal(mock.state.connections[1].closed, false);
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('reconnected'), 1);
});

test('default autoPong (ws default true) keeps the connection attached through many WS Pings', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-pong-ok', pingIntervalMs: 30, parkAfterMissedPings: 2, parkDelayMs: 5 });
  await conn.connect();
  await delay(240); // > 7 ping ticks
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0);
  const c = mock.state.connections[0];
  assert.equal(c.parked, false);
  assert.equal(c.missedPings, 0, `missedPings=${c.missedPings}`);
  assert.equal(mock.state.upgrades.length, 1);
  assert.equal(mock.state.connections.length, 1);
});

test('application ping/pong heartbeat: emits pong with RTT, and a missing pong triggers reconnect', async (t) => {
  const { mock, conn, rec } = await setup(
    t,
    { sessionId: 'sess-hb-0001' },
    { heartbeatIntervalMs: 50, heartbeatTimeoutMs: 60, initialBackoffMs: 40, maxBackoffMs: 120 },
  );
  await conn.connect();
  const pong = await rec.waitFor('pong', { timeout: 1500 });
  assert.equal(typeof pong.clientTimestamp, 'number');
  assert.equal(typeof pong.serverRecvTimestamp, 'number');
  assert.ok(pong.rttMs >= 0 && pong.rttMs < 1000);
  const pings = mock.received('ping');
  assert.equal(pings.length >= 1, true);
  assert.equal(typeof pings[0].frame.timestamp, 'number');

  // drop exactly the next application ping reply -> pong timeout -> terminate -> reconnect
  mock.settings.dropNextPongs = 1;
  const mark = rec.events.length;
  const err = await rec.waitFor('error', { pred: (e) => e.kind === 'heartbeat-timeout' && e.recoverable === true, timeout: 1500, after: mark });
  assert.equal(err.code, 'pong_timeout');
  assert.equal(conn.state !== 'attached' || rec.events.length > mark, true);
  const re = await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.deepEqual(re, { sessionId: 'sess-hb-0001', sameSession: true });
  assert.equal(conn.state, 'attached');
  assert.equal(mock.state.connections.length, 2);

  // heartbeats keep working on the new socket
  const mark2 = rec.events.length;
  const pong2 = await rec.waitFor('pong', { after: mark2, timeout: 1500 });
  assert.ok(pong2.rttMs >= 0);
  assert.equal(rec.count('fatal'), 0);
});

// ---------------------------------------------------------------------------
// delegation events / cancel / voice
// ---------------------------------------------------------------------------

test('delegation-created payload + client- and server-initiated cancel events', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-dlg-0001' });
  await conn.connect();
  mock.injectDelegation({
    delegation: { id: 'dlg_probe_1', target: 'client', type: 'delegation' },
    objective: '计算二加三等于多少，并把结果告诉用户',
    purpose: 'task',
    context: [
      { role: 'user', content: '计算二加三。' },
      { role: 'user', content: '把结果告诉我。' },
    ],
    owner_turn_id: '3',
    offset_ms: 12211,
    event_id: 'evt_created_1',
  });
  const created = await rec.waitFor('delegation-created');
  assert.deepEqual(created.delegation, { id: 'dlg_probe_1', target: 'client', type: 'delegation' });
  assert.equal(created.delegationId, 'dlg_probe_1');
  assert.equal(created.delegation_id, 'dlg_probe_1');
  assert.equal(created.objective, '计算二加三等于多少，并把结果告诉用户');
  assert.equal(created.purpose, 'task');
  assert.deepEqual(created.context, [
    { role: 'user', content: '计算二加三。' },
    { role: 'user', content: '把结果告诉我。' },
  ]);
  assert.equal(created.owner_turn_id, '3');
  assert.equal(created.ownerTurnId, '3');
  assert.equal(created.offset_ms, 12211);
  assert.equal(created.offsetMs, 12211);
  assert.equal(created.event_id, 'evt_created_1');
  assert.equal(created.eventId, 'evt_created_1');
  assert.equal(created.sessionId, 'sess-dlg-0001');

  // client-initiated cancel -> session.delegation.cancelled echo
  assert.equal(conn.sendDelegationCancel('dlg_probe_1'), true);
  const cancelled = await rec.waitFor('delegation-cancelled');
  assert.equal(cancelled.delegationId, 'dlg_probe_1');
  assert.equal(cancelled.delegation_id, 'dlg_probe_1');
  assert.equal(cancelled.reason, 'cancelled_by_user');
  assert.equal(typeof cancelled.eventId, 'string');
  assert.equal(cancelled.type, 'session.delegation.cancelled');
  assert.deepEqual(mock.received('session.delegation.cancel')[0].frame, {
    action: 'session.delegation.cancel',
    delegation_id: 'dlg_probe_1',
  });

  // repeated cancel of an already cancelled delegation is silent on the wire
  assert.equal(conn.sendDelegationCancel('dlg_probe_1'), true);
  await delay(50);
  assert.equal(rec.count('delegation-cancelled'), 1);

  // unknown delegation -> error frame delegation_cancel_failed -> 'error' event, connection stays usable
  const errP = rec.waitFor('error', { pred: (e) => e.code === 'delegation_cancel_failed' });
  assert.equal(conn.sendDelegationCancel('dlg_unknown'), true);
  const err = await errP;
  assert.equal(err.kind, 'server');
  assert.equal(err.recoverable, true);
  assert.equal(conn.state, 'attached');

  // server-pushed cancel for another delegation
  mock.injectDelegation({ delegation: { id: 'dlg_probe_2' } });
  await rec.waitFor('delegation-created', { pred: (d) => d.delegation.id === 'dlg_probe_2' });
  mock.injectDelegationCancel('dlg_probe_2', { reason: 'server_timeout', eventId: 'evt_cancel_x' });
  const pushed = await rec.waitFor('delegation-cancelled', { pred: (c) => c.delegationId === 'dlg_probe_2' });
  assert.equal(pushed.delegation_id, 'dlg_probe_2');
  assert.equal(pushed.reason, 'server_timeout');
  assert.equal(pushed.eventId, 'evt_cancel_x');
});

test('verifyVoice sends change_voice and distinguishes success from voice_unavailable', async (t) => {
  const { mock, conn, rec } = await setup(t, { availableVoices: ['xiaomo'] });
  await conn.connect();
  const ok = await conn.verifyVoice('xiaomo');
  assert.equal(ok.ok, true);
  assert.equal(ok.voiceId, 'xiaomo');
  assert.equal(ok.frame.action, 'voice_changed');
  assert.deepEqual(mock.received('change_voice')[0].frame, { action: 'change_voice', voice_name: 'xiaomo' });

  const bad = await conn.verifyVoice('alloy');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'voice_unavailable');
  assert.equal(bad.voiceId, 'alloy');
  assert.equal(mock.received('change_voice')[1].frame.voice_name, 'alloy');
  assert.ok(rec.payloads('error').some((e) => e.code === 'voice_unavailable' && e.recoverable === true && e.kind === 'server'));
  assert.equal(conn.state, 'attached');

  await assert.rejects(conn.verifyVoice('   '), (err) => err instanceof MossValidationError && err.code === 'INVALID_VOICE_ID');

  // the control channel is still healthy afterwards
  const res = await conn.configure({ replyLanguage: 'zh' });
  assert.equal(res.updatedSession, true);
});

test('accepted voice frame variants (session.updated) also resolve verifyVoice', async (t) => {
  const { mock, conn } = await setup(t, { availableVoices: ['tian'], voiceSuccessAction: 'session.updated' });
  await conn.connect();
  const ok = await conn.verifyVoice('tian');
  assert.equal(ok.ok, true);
  assert.equal(ok.frame.action, 'session.updated');
  assert.equal(mock.received('change_voice').length, 1);
});

// ---------------------------------------------------------------------------
// errors / fatal
// ---------------------------------------------------------------------------

test('HTTP 401 auth failure: error + fatal, no reconnect, API key never reaches logs or URLs', async (t) => {
  const logs = [];
  const logger = {
    debug: (message, meta) => logs.push(['debug', message, meta]),
    info: (message, meta) => logs.push(['info', message, meta]),
    warn: (message, meta) => logs.push(['warn', message, meta]),
    error: (message, meta) => logs.push(['error', message, meta]),
  };
  const mock = await startMockMoss({ port: 0, apiKey: 'expected-key-other' });
  const conn = new MossConnection({
    url: mock.url,
    apiKey: API_KEY,
    userId: USER,
    model: MODEL,
    logger,
    initialBackoffMs: 30,
    heartbeatIntervalMs: 0,
  });
  const rec = createRecorder(conn);
  track(t, mock, conn);

  const errP = rec.waitFor('error', { pred: (e) => e.kind === 'auth' });
  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.code === 'invalid_api_key');
  const err = await errP;
  assert.equal(err.kind, 'auth');
  assert.equal(err.status, 401);
  assert.equal(err.recoverable, false);
  assert.equal(err.code, 'invalid_api_key');
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'auth');
  assert.equal(fatal.status, 401);
  assert.equal(fatal.recoverable, false);
  assert.equal(conn.state, 'closed');
  assert.equal(rec.count('fatal'), 1);

  await delay(160);
  assert.equal(mock.state.upgrades.length, 1, 'auth failure must not be retried');
  assert.equal(mock.state.upgrades[0].status, 401);
  assert.equal(mock.state.connections.length, 0);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(rec.count('session-attached'), 0);

  const dumped = JSON.stringify(logs);
  assert.ok(logs.length > 0, 'logger should receive diagnostics');
  assert.equal(dumped.includes(API_KEY), false, 'apiKey leaked into logger output');
  assert.equal(dumped.includes('expected-key-other'), false);
  assert.equal(dumped.includes('Bearer '), false, 'Authorization header material must not be logged');
  assert.equal(JSON.stringify(mock.state.upgrades.map((u) => u.url)).includes(API_KEY), false);
  assert.equal(inspect(conn, { depth: 1 }).includes(API_KEY), false, 'apiKey must not be an enumerable instance field');
  assert.equal(conn.state, 'closed');
});

test('attach rejection: invalid_public_request then server close 1008 -> error + fatal(auth, 1008), no reconnect', async (t) => {
  const { mock, conn, rec } = await setup(
    t,
    { rejectAttach: { code: 'invalid_public_request', closeCode: 1008, closeReason: 'Invalid attach request', closeDelayMs: 10 } },
    { initialBackoffMs: 30 },
  );
  const errP = rec.waitFor('error', { pred: (e) => e.kind === 'attach-rejected' });
  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.info?.kind === 'auth' && err.code === 'invalid_public_request');
  const err = await errP;
  assert.equal(err.code, 'invalid_public_request');
  assert.equal(err.recoverable, false);
  assert.equal(err.kind, 'attach-rejected');
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'auth');
  assert.equal(fatal.closeCode, 1008);
  assert.equal(fatal.closeReason, 'Invalid attach request');
  assert.equal(fatal.code, 'invalid_public_request');
  assert.equal(fatal.recoverable, false);
  assert.equal(conn.state, 'closed');
  assert.equal(mock.state.upgrades.length, 1);

  await delay(140);
  assert.equal(mock.state.upgrades.length, 1, 'attach/auth failures must not reconnect');
  assert.equal(mock.state.connections.length, 1);
  assert.equal(rec.count('fatal'), 1);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(mock.state.sessions.size, 0, 'no session was allocated for the rejected attach');
});

test('attach rejection falls back to fatal after attachRejectGraceMs if the server never closes', async (t) => {
  const { mock, conn, rec } = await setup(
    t,
    { rejectAttach: { code: 'invalid_public_request', closeDelayMs: 5000 } },
    { attachRejectGraceMs: 60, initialBackoffMs: 30 },
  );
  const connectP = conn.connect();
  connectP.catch(() => {});
  const err = await rec.waitFor('error', { pred: (e) => e.kind === 'attach-rejected' });
  assert.equal(err.code, 'invalid_public_request');
  const fatal = await rec.waitFor('fatal', { timeout: 1500 });
  assert.equal(fatal.kind, 'attach-rejected');
  assert.equal(fatal.code, 'invalid_public_request');
  assert.equal(fatal.recoverable, false);
  await assert.rejects(connectP, (e) => e.code === 'invalid_public_request');
  assert.equal(conn.state, 'closed');
  await delay(100);
  assert.equal(mock.state.upgrades.length, 1);
  assert.equal(rec.count('fatal'), 1);
});

test('unexpected-response HTTP 400 is fatal (no reconnect)', async (t) => {
  const mock = await startMockMoss({ port: 0 });
  // Force a non-429 4xx upgrade rejection by wrapping the mock's upgrade listener order:
  // use a tiny raw HTTP server instead of the mock for this one.
  await mock.close();
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => res.end());
  let upgrades = 0;
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    const body = JSON.stringify({ error: { code: 'bad_request', message: 'bad upgrade' } });
    socket.end(
      `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const conn = new MossConnection({ url: `ws://127.0.0.1:${port}/v1/realtime`, apiKey: API_KEY, userId: USER, heartbeatIntervalMs: 0, initialBackoffMs: 20 });
  const rec = createRecorder(conn);
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.code === 'bad_request');
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'http');
  assert.equal(fatal.status, 400);
  assert.equal(fatal.recoverable, false);
  await delay(100);
  assert.equal(upgrades, 1, '4xx upgrade failures must not be retried');
  assert.equal(conn.state, 'closed');
});

// ---------------------------------------------------------------------------
// frames / resilience
// ---------------------------------------------------------------------------

test('every action frame is emitted as frame; unknown actions and malformed JSON are ignored without crashing', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  mock.injectFrame('mock.unknown.action', { foo: 'bar' });
  const unknown = await rec.waitFor('frame', { pred: (f) => f.action === 'mock.unknown.action' });
  assert.deepEqual(unknown.data, { foo: 'bar' });
  assert.equal(unknown.raw.action, 'mock.unknown.action');

  // raw malformed JSON on the wire: ignored, connection unaffected
  mock.activeConnection.ws.send('not-json{{{');
  mock.injectFrame({ action: 'mock.other', data: { n: 1 }, extra: 'top-level' });
  const other = await rec.waitFor('frame', { pred: (f) => f.action === 'mock.other' });
  assert.deepEqual(other.data, { n: 1 });
  assert.equal(other.raw.extra, 'top-level');

  await delay(30);
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('error'), 0);

  // still responsive after unknown/malformed frames
  const res = await conn.configure({ replyLanguage: 'zh' });
  assert.equal(res.updatedSession, true);
  const actions = rec.payloads('frame').map((f) => f.action);
  for (const expected of ['session_attached', 'mock.unknown.action', 'mock.other', 'session.updated', 'media.configured']) {
    assert.ok(actions.includes(expected), `frame event missing action ${expected}`);
  }
});

// ---------------------------------------------------------------------------
// H11: output sample-rate labelling / media.configured matching
// ---------------------------------------------------------------------------

test('H11 output rate is 48000 before negotiation and after reconnect until a media.configured matches the active round-trip', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-rate-0001' }, { initialBackoffMs: 30, maxBackoffMs: 90 });
  assert.equal(DEFAULT_OUTPUT_SAMPLE_RATE, 48000);
  assert.equal(conn.outputSampleRate, 48000);
  await conn.connect();
  assert.equal(conn.outputSampleRate, 48000);

  // First attach without any media.configure: M0 raw default is 48000 Hz.
  mock.injectAudio({ chunkId: '1', runId: 'run-pre', pcm: Buffer.alloc(960, 1) });
  const pre = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-pre' });
  assert.equal(pre.sampleRate, 48000);
  assert.equal(mock.received('media.configure').length, 0);

  // Unsolicited media.configured with no active round-trip must not pollute the rate.
  mock.injectFrame('media.configured', {
    error: '',
    output_audio: { format: 'pcm16', sample_rate: 16000 },
    input_audio: { format: 'pcm16', sample_rate: 16000 },
  });
  await delay(30);
  assert.equal(conn.outputSampleRate, 48000);
  mock.injectAudio({ chunkId: '2', runId: 'run-unsolicited', pcm: Buffer.alloc(960, 2) });
  const uns = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-unsolicited' });
  assert.equal(uns.sampleRate, 48000);

  // Explicit configure 24000 -> label switches only after the matched ack.
  const res = await conn.configure({ outputSampleRate: 24000, instructions: 'rate test' });
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.outputSampleRate, 24000);
  mock.injectAudio({ chunkId: '1', runId: 'run-24k', pcm: Buffer.alloc(480, 3) });
  const a24 = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-24k' });
  assert.equal(a24.sampleRate, 24000);

  // Reconnect: the stale 24000 label must NOT survive before re-negotiation.
  const markReconnect = rec.events.length;
  mock.dropActive();
  const re = await rec.waitFor('reconnected', { after: markReconnect, timeout: 3000 });
  assert.deepEqual(re, { sessionId: 'sess-rate-0001', sameSession: true });
  assert.equal(conn.outputSampleRate, 48000, 'reconnect resets the downstream label to the M0 default');
  mock.injectAudio({ chunkId: '1', runId: 'run-reconnect-pre', pcm: Buffer.alloc(960, 4) });
  const aRecPre = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-reconnect-pre' });
  assert.equal(aRecPre.sampleRate, 48000);
  await delay(20);

  // Re-configure without an explicit rate re-requests the last negotiated rate (24000), not 48000.
  const res2 = await conn.configure({ instructions: 'rate test after reconnect' });
  const mediaFrames = mock.received('media.configure');
  assert.equal(mediaFrames.at(-1).connId, 2);
  assert.equal(mediaFrames.at(-1).frame.output_audio.sample_rate, 24000);
  assert.equal(res2.media.outputSampleRate, 24000);
  mock.injectAudio({ chunkId: '1', runId: 'run-24k-again', pcm: Buffer.alloc(480, 5) });
  const aAgain = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-24k-again' });
  assert.equal(aAgain.sampleRate, 24000);

  // Late / unsolicited ack after completion must never rewrite the label again.
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 16000 } });
  await delay(30);
  assert.equal(conn.outputSampleRate, 24000);
  const result = await conn.configure({ outputSampleRate: 48000 });
  assert.equal(result.media.outputSampleRate, 48000);
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 16000 } });
  await delay(30);
  assert.equal(conn.outputSampleRate, 48000);
  assert.deepEqual(
    rec.payloads('error').filter((e) => e.kind !== 'network'),
    [],
    'only the expected drop-induced network error may be emitted',
  );
});

test('H11 media.configured completes only the active media.configure round-trip whose rate it echoes', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionUpdated: 250, mediaConfigured: 300 } });
  await conn.connect();
  const p = conn.configure({ outputSampleRate: 24000, instructions: 'mismatch' });
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await eventually(() => mock.received('session.update').length === 1);
  // While session.update is in flight, a media.configured cannot complete it.
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 24000 } });
  await delay(20);
  assert.equal(settled, false, 'media.configured must not complete session.update');

  await eventually(() => mock.received('media.configure').length === 1);
  // While media.configure is in flight: wrong echoed rate and unrelated session.updated are ignored.
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 16000 } });
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 48000 } });
  mock.injectFrame('session.updated', { error: '', tools: [] });
  await delay(30);
  assert.equal(settled, false);
  assert.equal(conn.outputSampleRate, 48000, 'mismatched media.configured must not change the label');
  const res = await p;
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.outputSampleRate, 24000);
  assert.equal(res.sessionUpdated.tools.length, 0);
});

// ---------------------------------------------------------------------------
// H12: requested/actual session id reconciliation + connect parameter conflicts
// ---------------------------------------------------------------------------

test('H12 connect("A") assigned B reconnects to B after a drop and sends session_id:null after B expires (never A again)', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-actual-B' });
  const info = await conn.connect('sess-requested-A');
  assert.equal(info.requested, 'sess-requested-A');
  assert.equal(info.sessionId, 'sess-actual-B');
  assert.equal(info.sameSession, false);
  assert.equal(conn.sessionId, 'sess-actual-B');

  mock.dropActive();
  const re1 = await rec.waitFor('reconnected', { timeout: 3000 });
  assert.deepEqual(re1, { sessionId: 'sess-actual-B', sameSession: true });
  let attaches = mock.received('attach_session');
  assert.equal(attaches.length, 2);
  assert.equal(attaches[1].frame.session_id, 'sess-actual-B', 'reconnect must use the assigned id, not the stale requested A');

  // Now B expires: markSessionExpired clears both ids; the next attach asks for a fresh session (null).
  mock.expireSession('sess-fresh-C');
  const mark = rec.events.length;
  mock.injectFrame('error', { type: 'error', error: { code: 'session_expired', message: 'expired' } });
  const expired = await rec.waitFor('error', { pred: (e) => e.kind === 'session-expired', after: mark, timeout: 2000 });
  assert.equal(expired.code, 'session_expired');
  const changed = await rec.waitFor('session-changed', { after: mark, timeout: 3000 });
  assert.deepEqual(changed, { requested: 'sess-actual-B', actual: 'sess-fresh-C' });
  const re2 = await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.deepEqual(re2, { sessionId: 'sess-fresh-C', sameSession: false });
  await eventually(() => mock.received('attach_session').length === 3);
  attaches = mock.received('attach_session');
  assert.equal(attaches[2].frame.session_id, null, 'after expiry the fresh attach sends session_id:null');
  assert.deepEqual(
    attaches.map((a) => a.frame.session_id),
    ['sess-requested-A', 'sess-actual-B', null],
  );
  assert.equal(conn.sessionId, 'sess-fresh-C');
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('fatal'), 0);
});

test('connect(): in-flight or already-attached calls with a different sessionId reject instead of silently ignoring it', async (t) => {
  const { mock, conn } = await setup(t, { sessionId: 'sess-assigned', delays: { sessionAttached: 90 } });
  const first = conn.connect('sess-one');
  const same = conn.connect('sess-one');
  assert.equal(same, first, 'same in-flight request is idempotent');
  await assert.rejects(conn.connect('sess-two'), (err) => err instanceof MossConnectionError && err.code === 'connect_in_progress');
  const info = await first;
  assert.equal(info.sessionId, 'sess-assigned');
  assert.equal(info.requested, 'sess-one');

  // Already attached: no-arg / current-id calls stay idempotent.
  assert.equal(await conn.connect(), info);
  assert.equal(await conn.connect('sess-assigned'), info);
  // A different requested id must reject, not silently return the old resolved promise.
  await assert.rejects(conn.connect('sess-other'), (err) => err instanceof MossConnectionError && err.code === 'already_connected');
  await assert.rejects(conn.connect('sess-one'), (err) => err instanceof MossConnectionError && err.code === 'already_connected');
  assert.equal(mock.received('attach_session').length, 1);
});

// ---------------------------------------------------------------------------
// H13: unified scrub()/sanitize() on every outward error / raw surface
// ---------------------------------------------------------------------------

test('H13 server-echoed API key/Bearer is scrubbed from error events, raw allow-lists, frame events, append-rejected and logs', async (t) => {
  const logs = [];
  const logger = {
    debug: (message, meta) => logs.push(['debug', message, meta]),
    info: (message, meta) => logs.push(['info', message, meta]),
    warn: (message, meta) => logs.push(['warn', message, meta]),
    error: (message, meta) => logs.push(['error', message, meta]),
  };
  const { mock, conn, rec } = await setup(t, {}, { logger });
  await conn.connect();

  const echoed = `auth failed for ${API_KEY} (Authorization: Bearer ${API_KEY})`;
  mock.injectFrame({
    action: 'error',
    type: 'error',
    data: { type: 'error', error: { code: `code_${API_KEY}`, message: echoed, debug: `raw ${API_KEY}` } },
    extra: `Bearer ${API_KEY}`,
    authorization: `Bearer ${API_KEY}`,
  });
  const err = await rec.waitFor('error', { pred: (e) => e.kind === 'server' });
  assert.equal(err.message.includes(API_KEY), false);
  assert.ok(err.message.includes('[redacted]'));
  assert.equal(err.code.includes(API_KEY), false);
  assert.equal(JSON.stringify(err).includes(API_KEY), false);
  assert.equal('extra' in err.raw, false, 'error raw allow-list drops unknown top-level fields');
  assert.equal('authorization' in err.raw, false);
  assert.equal(JSON.stringify(err.raw).includes(API_KEY), false);

  // The generic `frame` event is sanitized too (secret-named keys redacted, strings scrubbed).
  const errFrame = rec.payloads('frame').find((f) => f.action === 'error');
  assert.ok(errFrame);
  assert.equal(JSON.stringify(errFrame).includes(API_KEY), false);
  assert.equal(errFrame.data.error.message.includes(API_KEY), false);

  // Append rejection payload: server echoes the key in code and message.
  mock.queueAppendBehavior({ mode: 'drop' });
  await conn.sendAppend({ kind: 'thinking', delegationId: 'dlg_echo', eventId: 'evt-echo', content: '进度', status: 'in_progress' });
  const rejectedP = rec.waitFor('append-rejected', { pred: (a) => a.eventId === 'evt-echo' });
  mock.injectFrame({
    action: 'error',
    type: 'error',
    data: {
      type: 'error',
      error: {
        code: `reject_${API_KEY}`,
        message: `reject ${API_KEY} Bearer ${API_KEY}`,
        client_event_id: 'evt-echo',
      },
    },
    authorization: `Bearer ${API_KEY}`,
  });
  const rejected = await rejectedP;
  assert.equal(rejected.eventId, 'evt-echo');
  assert.equal(rejected.code.includes(API_KEY), false);
  assert.ok(rejected.code.includes('[redacted]'));
  assert.equal(rejected.message.includes(API_KEY), false);
  assert.ok(rejected.message.includes('[redacted]'));
  assert.equal(JSON.stringify(rejected).includes(API_KEY), false);
  assert.equal(rec.count('append-timeout'), 0);

  // No log record may carry the key either.
  const dumped = JSON.stringify(logs);
  assert.ok(logs.length > 0);
  assert.equal(dumped.includes(API_KEY), false, 'api key leaked into logger output');
  assert.equal(dumped.includes(encodeURIComponent(API_KEY)), false);
});

test('H13 attach rejection echoing the key is scrubbed in error/fatal/closeReason/raw and logs', async (t) => {
  const logs = [];
  const logger = {
    debug: (message, meta) => logs.push(['debug', message, meta]),
    info: (message, meta) => logs.push(['info', message, meta]),
    warn: (message, meta) => logs.push(['warn', message, meta]),
    error: (message, meta) => logs.push(['error', message, meta]),
  };
  const mock = await startMockMoss({
    port: 0,
    rejectAttach: {
      code: `bad_${API_KEY}`,
      message: `invalid key ${API_KEY}`,
      closeCode: 1008,
      closeReason: `closing Bearer ${API_KEY}`,
      closeDelayMs: 10,
    },
  });
  const conn = makeConn(mock, { logger, initialBackoffMs: 30 });
  const rec = createRecorder(conn);
  track(t, mock, conn);

  const errP = rec.waitFor('error', { pred: (e) => e.kind === 'attach-rejected' });
  const connectP = conn.connect();
  connectP.catch(() => {});
  const err = await errP;
  const fatal = await rec.waitFor('fatal');
  assert.equal(err.message.includes(API_KEY), false);
  assert.equal(err.code.includes(API_KEY), false);
  assert.equal(JSON.stringify(err).includes(API_KEY), false);
  assert.equal(fatal.message.includes(API_KEY), false);
  assert.equal(fatal.code.includes(API_KEY), false);
  assert.equal(fatal.closeReason.includes(API_KEY), false);
  assert.ok(fatal.closeReason.includes('[redacted]'));
  assert.equal(JSON.stringify(fatal).includes(API_KEY), false);
  assert.equal(JSON.stringify(logs).includes(API_KEY), false);
  await assert.rejects(
    connectP,
    (e) =>
      e instanceof MossConnectionError &&
      e.message.includes(API_KEY) === false &&
      e.info?.message.includes(API_KEY) === false &&
      JSON.stringify(e.info?.raw ?? {}).includes(API_KEY) === false,
  );
  assert.equal(conn.state, 'closed');
});

test('H13 ConfigureResult raw and MossServerError are scrubbed and allow-listed when the server echoes the key', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionUpdated: 400, mediaConfigured: 420 } });
  await conn.connect();

  // session.update acknowledged with a non-empty error echoing the key -> MossServerError.
  const p1 = conn.configure({ instructions: 'x', timeoutMs: 2000 });
  await eventually(() => mock.received('session.update').length === 1);
  mock.injectFrame('session.updated', {
    error: `bad ${API_KEY} Authorization: Bearer ${API_KEY}`,
    tools: [],
    echo: API_KEY,
    secret_token: API_KEY,
  });
  await assert.rejects(p1, (err) => {
    assert.ok(err instanceof MossServerError);
    assert.equal(err.name, 'MossServerError');
    assert.equal(err.code, 'session_update_failed');
    assert.equal(err.message.includes(API_KEY), false);
    assert.ok(err.message.includes('[redacted]'));
    assert.equal(JSON.stringify(err.raw).includes(API_KEY), false);
    assert.equal('echo' in err.raw, false, 'raw allow-list drops unknown fields');
    assert.equal('secret_token' in err.raw, false);
    return true;
  });
  // Let the delayed real ack land with no active control: ignored (socket still usable).
  await delay(450);
  assert.equal(conn.state, 'attached');
  assert.equal(conn.outputSampleRate, 48000);

  // Successful media.configured echoing the key in known + unknown fields.
  const p2 = conn.configure({ outputSampleRate: 24000, timeoutMs: 2000 });
  await eventually(() => mock.received('media.configure').length === 1);
  mock.injectFrame('media.configured', {
    error: '',
    output_audio: { format: 'pcm16', sample_rate: 24000, echo: `Bearer ${API_KEY}` },
    input_audio: { format: 'pcm16', sample_rate: 16000 },
    playback: 'client',
    note: `credential ${API_KEY}`,
    authorization: `Bearer ${API_KEY}`,
    secret_token: API_KEY,
  });
  const res = await p2;
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(JSON.stringify(res).includes(API_KEY), false);
  assert.equal('note' in res.media.raw, false, 'media raw allow-list drops unknown fields');
  assert.equal('authorization' in res.media.raw, false);
  assert.equal('secret_token' in res.media.raw, false);
  assert.equal(JSON.stringify(res.media.raw.output_audio).includes(API_KEY), false);
  assert.ok(res.media.raw.output_audio.echo.includes('[redacted]'));
  await delay(450);

  // media.configured error ack echoing the key -> MossServerError with sanitized raw.
  const p3 = conn.configure({ outputSampleRate: 16000, timeoutMs: 2000 });
  await eventually(() => mock.received('media.configure').length === 2);
  mock.injectFrame('media.configured', {
    error: `media bad ${API_KEY} Bearer ${API_KEY}`,
    output_audio: { format: 'pcm16', sample_rate: 16000, note: `echo ${API_KEY}` },
    extra: API_KEY,
  });
  await assert.rejects(p3, (err) => {
    assert.ok(err instanceof MossServerError);
    assert.equal(err.code, 'media_configure_failed');
    assert.equal(err.message.includes(API_KEY), false);
    assert.ok(err.message.includes('[redacted]'));
    assert.equal(JSON.stringify(err.raw).includes(API_KEY), false);
    assert.equal('extra' in err.raw, false);
    assert.ok(JSON.stringify(err.raw.output_audio).includes('[redacted]'));
    return true;
  });
  assert.equal(conn.outputSampleRate, 24000, 'an error ack must not rewrite the negotiated rate');
  assert.equal(rec.count('fatal'), 0);
});

test('H13 verifyVoice return (success frame and error message) is scrubbed', async (t) => {
  const { mock, conn, rec } = await setup(t, { availableVoices: ['xiaomo'], delays: { voice: 300 } });
  await conn.connect();

  const okP = conn.verifyVoice('xiaomo');
  await eventually(() => mock.received('change_voice').length === 1);
  mock.injectFrame('voice_changed', {
    voice_name: 'xiaomo',
    message: `changed with ${API_KEY} Bearer ${API_KEY}`,
    authorization: `Bearer ${API_KEY}`,
    echo: API_KEY,
  });
  const ok = await okP;
  assert.equal(ok.ok, true);
  assert.equal(JSON.stringify(ok).includes(API_KEY), false);
  assert.equal(ok.frame.data.message.includes(API_KEY), false);
  assert.ok(ok.frame.data.message.includes('[redacted]'));
  assert.equal(ok.frame.data.authorization, '[redacted]');
  assert.equal(ok.frame.data.echo.includes(API_KEY), false);
  assert.equal(JSON.stringify(ok.frame.raw).includes(API_KEY), false);
  await delay(330);

  const badP = conn.verifyVoice('alloy');
  await eventually(() => mock.received('change_voice').length === 2);
  mock.injectFrame('error', {
    error: {
      code: 'voice_unavailable',
      message: `voice unavailable ${API_KEY} Bearer ${API_KEY}`,
      authorization: `Bearer ${API_KEY}`,
    },
  });
  const bad = await badP;
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'voice_unavailable');
  assert.equal(JSON.stringify(bad).includes(API_KEY), false);
  assert.ok(bad.message.includes('[redacted]'));
  assert.equal(rec.count('fatal'), 0);
  assert.equal(conn.state, 'attached');
});

// ---------------------------------------------------------------------------
// M15: control ack matching / timeout isolation / session_expired priority
// ---------------------------------------------------------------------------

test('M15 control round-trips complete only on the matching ack type and echoed fields', async (t) => {
  const { mock, conn } = await setup(t, { delays: { sessionUpdated: 220, mediaConfigured: 220 } });
  await conn.connect();
  const p = conn.configure({ replyLanguage: 'zh', outputSampleRate: 24000, timeoutMs: 2000 });
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await eventually(() => mock.received('session.update').length === 1);
  // Stale/wrong-echo session.updated + unrelated media.configured must not complete session.update.
  mock.injectFrame('session.updated', { error: '', tools: [], reply_language: 'fr' });
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 24000 } });
  await delay(30);
  assert.equal(settled, false);

  await eventually(() => mock.received('media.configure').length === 1);
  // Wrong echoed rate / unrelated session.updated must not complete media.configure.
  mock.injectFrame('media.configured', { error: '', output_audio: { sample_rate: 16000 } });
  mock.injectFrame('session.updated', { error: '', tools: [] });
  await delay(30);
  assert.equal(conn.outputSampleRate, 48000, 'wrong-rate media.configured must not change the rate');
  assert.equal(settled, false);

  const res = await p;
  assert.equal(res.sessionUpdated.replyLanguage, 'zh');
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.outputSampleRate, 24000);
});

test('session.update ack matching: tools echoed in alphabetical order (not registration order) still complete configure', async (t) => {
  const { mock, conn, rec } = await setup(t);
  await conn.connect();
  const makeTool = (name) => ({ type: 'function', name, description: `${name} tool`, parameters: { type: 'object', properties: {} } });
  // Deliberately non-alphabetical registration order; the mock (like real MOSS) echoes tools sorted by name.
  const sentNames = ['zeta_lookup', 'alpha_lookup', 'mid_lookup'];
  const sortedNames = [...sentNames].sort();
  assert.notDeepEqual(sentNames, sortedNames, 'fixture must not already be alphabetical');
  const res = await conn.configure({ tools: sentNames.map(makeTool), outputSampleRate: 24000, timeoutMs: 1500 });
  const update = mock.received('session.update')[0].frame;
  assert.deepEqual(
    update.session.tools.map((tool) => tool.name),
    sentNames,
    'tools must be sent in registration order',
  );
  const echoed = rec.payloads('frame').filter((f) => f.action === 'session.updated');
  assert.equal(echoed.length, 1);
  assert.deepEqual(echoed[0].data.tools, sortedNames, 'server echoes tool names in alphabetical order');
  assert.equal(res.updatedSession, true);
  assert.deepEqual(res.sessionUpdated.tools, sortedNames);
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.outputSampleRate, 24000);
  assert.equal(conn.state, 'attached');
  assert.equal(mock.received('media.configure').length, 1, 'media.configure must follow the accepted session.update ack');
  assert.equal(rec.payloads('frame').filter((f) => f.action === 'media.configured').length, 1);
  assert.equal(rec.count('error'), 0);
  assert.equal(rec.count('fatal'), 0);
});

const toolEchoMismatchCases = [
  {
    label: 'a missing tool',
    sent: ['zeta_lookup', 'mid_lookup', 'alpha_lookup'],
    echoed: ['alpha_lookup', 'mid_lookup'],
  },
  {
    label: 'a renamed tool',
    sent: ['zeta_lookup', 'mid_lookup', 'alpha_lookup'],
    echoed: ['alpha_lookup', 'mid_lookup', 'omega_lookup'],
  },
  {
    label: 'the same length but different duplicate counts',
    sent: ['zeta_lookup', 'alpha_lookup', 'alpha_lookup'],
    echoed: ['alpha_lookup', 'zeta_lookup', 'zeta_lookup'],
  },
];
for (const { label, sent, echoed } of toolEchoMismatchCases) {
  test(`session.update ack matching: a tool echo with ${label} is not accepted`, async (t) => {
    // Delay the real (matching) alphabetical ack so only the injected mismatching echo can be observed.
    const { mock, conn } = await setup(t, { delays: { sessionUpdated: 5000 } }, { initialBackoffMs: 30, maxBackoffMs: 60 });
    await conn.connect();
    const tools = sent.map((name) => ({ type: 'function', name, description: `${name} tool`, parameters: { type: 'object', properties: {} } }));
    const p = conn.configure({ tools, timeoutMs: 260 });
    let settled = false;
    p.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await eventually(() => mock.received('session.update').length === 1);
    mock.injectFrame('session.updated', { error: '', tools: echoed });
    await delay(70);
    assert.equal(settled, false, `a mismatching tool echo (${label}) must not complete session.update`);
    assert.equal(mock.received('media.configure').length, 0, 'media.configure must not be sent before a matching session.update ack');
    await assert.rejects(p, (err) => err instanceof MossConnectionError && err.code === 'timeout');
    assert.equal(mock.received('media.configure').length, 0);
  });
}

test('session.update ack matching: a tools-only session.updated state push (no reply_language) after attach does not complete configure; only the echo with the requested reply_language does', async (t) => {
  // Delay the mock's real session.updated so the only frames during the control are the ones injected here.
  const { mock, conn } = await setup(t, { delays: { sessionUpdated: 5000 } });
  await conn.connect();
  const makeTool = (name) => ({ type: 'function', name, description: `${name} tool`, parameters: { type: 'object', properties: {} } });
  const sentNames = ['zeta_lookup', 'mid_lookup', 'alpha_lookup'];
  const echoedTools = [...sentNames].sort();
  const p = conn.configure({ replyLanguage: 'zh', tools: sentNames.map(makeTool), outputSampleRate: 24000, timeoutMs: 1500 });
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await eventually(() => mock.received('session.update').length === 1);
  const update = mock.received('session.update')[0].frame;
  assert.equal(update.session.reply_language, 'zh');
  assert.deepEqual(update.session.tools.map((tool) => tool.name), sentNames);

  // Attach-time state snapshot pushed by the server: same tools, but no reply_language echo.
  mock.injectFrame('session.updated', { error: '', tools: echoedTools });
  await delay(70);
  assert.equal(settled, false, 'a tools-only session.updated without reply_language must not complete session.update');
  assert.equal(mock.received('media.configure').length, 0, 'media.configure must wait for the real acknowledgement');

  // A wrong reply_language echo is not the acknowledgement either.
  mock.injectFrame('session.updated', { error: '', tools: echoedTools, reply_language: 'en' });
  await delay(70);
  assert.equal(settled, false, 'a mismatching reply_language must not complete session.update');
  assert.equal(mock.received('media.configure').length, 0);

  // The real echo carries the requested reply_language → completes session.update and configure proceeds.
  mock.injectFrame('session.updated', { error: '', tools: echoedTools, reply_language: 'zh' });
  await eventually(() => mock.received('media.configure').length === 1);
  const res = await p;
  assert.equal(res.updatedSession, true);
  assert.equal(res.sessionUpdated.replyLanguage, 'zh');
  assert.deepEqual(res.sessionUpdated.tools, echoedTools);
  assert.equal(res.media.outputSampleRate, 24000);
  assert.equal(conn.state, 'attached');
});

test('M15 change_voice (session.updated variant) succeeds only on error=="" and a reply naming the requested voice', async (t) => {
  const { mock, conn } = await setup(t, { availableVoices: ['tian'], voiceSuccessAction: 'session.updated', delays: { voice: 300 } });
  await conn.connect();
  const p = conn.verifyVoice('tian');
  let settled = false;
  p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await eventually(() => mock.received('change_voice').length === 1);
  // Generic session.updated / wrong voice / wrong action while change_voice waits: none may resolve it.
  mock.injectFrame('session.updated', { error: '', tools: [], reply_language: 'zh' });
  mock.injectFrame('session.updated', { error: '', tools: [], voice_name: 'other' });
  mock.injectFrame('voice_changed', { voice_name: 'other' });
  await delay(60);
  assert.equal(settled, false, 'unrelated session.updated / wrong voice must not be accepted as voice success');
  const ok = await p;
  assert.equal(ok.ok, true);
  assert.equal(ok.frame.action, 'session.updated');
  // Mock now echoes the probe-P13 shape ({name:<requested id>}); the matcher accepts name / voice_name echoes.
  assert.equal(ok.frame.data.name, 'tian');
  assert.equal(mock.received('change_voice').length, 1);
});

test('M15 session.updated acknowledging change_voice with a non-empty error is a failure, not success', async (t) => {
  const { mock, conn } = await setup(t, {
    availableVoices: ['tian'],
    voiceSuccessAction: 'session.updated',
    delays: { voice: 400 },
  });
  await conn.connect();
  const p = conn.verifyVoice('tian');
  await eventually(() => mock.received('change_voice').length === 1);
  mock.injectFrame('session.updated', { error: `voice rejected ${API_KEY}`, tools: [], voice_name: 'tian' });
  const bad = await p;
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'voice_change_failed');
  assert.equal(bad.message.includes(API_KEY), false);
  assert.ok(bad.message.includes('[redacted]'));
  // Control channel remains healthy (the delayed real ack is ignored as unsolicited).
  const res = await conn.configure({ replyLanguage: 'en' });
  assert.equal(res.updatedSession, true);
  assert.equal(res.sessionUpdated.replyLanguage, 'en');
  assert.equal(conn.state, 'attached');
});

test('M15 session_expired during an in-flight control rejects that control AND reconnects with a fresh session', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionUpdated: 5000 } }, { initialBackoffMs: 30, maxBackoffMs: 90 });
  await conn.connect();
  const p = conn.configure({ instructions: 'in flight', timeoutMs: 2500 });
  await eventually(() => mock.received('session.update').length === 1);
  const mark = rec.events.length;
  mock.injectFrame('error', { type: 'error', error: { code: 'session_expired', message: 'expired mid-control' } });
  await assert.rejects(p, (err) => err instanceof MossServerError && err.code === 'session_expired');
  const expired = await rec.waitFor('error', { pred: (e) => e.kind === 'session-expired', after: mark, timeout: 1500 });
  assert.equal(expired.code, 'session_expired');
  assert.equal(
    rec.payloads('error').filter((e) => e.kind === 'server').length,
    0,
    'session_expired must be classified as session-expired, not swallowed as a generic server error',
  );
  const re = await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.equal(re.sessionId, 'sess-gen-0001');
  assert.equal(re.sameSession, false);
  const attaches = mock.received('attach_session');
  assert.equal(attaches.length, 2);
  assert.equal(attaches[1].frame.session_id, null);
  assert.equal(conn.sessionId, 'sess-gen-0001');
  assert.notEqual(conn.sessionId, 'sess-A-0001');
  assert.equal(conn.state, 'attached');
  assert.equal(rec.count('fatal'), 0);
});

test('M15 a control timeout isolates/drains the old socket so a late ack from it cannot complete the next round-trip', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { sessionUpdated: 500 } }, { initialBackoffMs: 30, maxBackoffMs: 80 });
  await conn.connect();
  const oldSock = conn.currentSocket;
  assert.ok(oldSock);
  const first = conn.configure({ replyLanguage: 'zh', instructions: 'first', timeoutMs: 60 });
  await eventually(() => mock.received('session.update').length === 1);
  await assert.rejects(first, (err) => err instanceof MossConnectionError && err.code === 'timeout');
  assert.equal(oldSock.abandoned, true, 'timed-out socket must be abandoned');

  // Reconnect on a clean socket; make the next ack slow enough to inject a stale frame during it.
  mock.setDelay('sessionUpdated', 200);
  mock.setDelay('mediaConfigured', 0);
  const mark = rec.events.length;
  const re = await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.equal(re.sessionId, 'sess-A-0001');
  await eventually(() => mock.state.connections.length === 2);
  assert.notEqual(conn.currentSocket, oldSock);

  const second = conn.configure({ replyLanguage: 'en', instructions: 'second', timeoutMs: 2000 });
  let settled = false;
  second.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await eventually(() => mock.received('session.update', 2).length === 1);
  // Simulate a late ack arriving from the abandoned socket while the new round-trip is active.
  conn.onSocketMessage(
    oldSock,
    Buffer.from(JSON.stringify({ action: 'session.updated', data: { error: '', tools: [], reply_language: 'stale' } })),
    false,
  );
  await delay(30);
  assert.equal(settled, false, 'a late frame from the isolated old socket must be drained/ignored');
  const res = await second;
  assert.equal(res.sessionUpdated.replyLanguage, 'en');
  assert.equal(mock.received('session.update').at(-1).connId, 2);
  assert.equal(mock.received('media.configure').at(-1).connId, 2);
});

// ---------------------------------------------------------------------------
// M16: audio contexts per (runId, chunkId) / backpressure + PCM validation / pong timestamp
// ---------------------------------------------------------------------------

test('M16 audio contexts are keyed by (runId, chunkId); orphan/context-only and done/stop never mispair later runs', async (t) => {
  const { mock, conn, rec } = await setup(t, { sessionId: 'sess-audio-key' });
  await conn.connect();
  await conn.configure({ outputSampleRate: 24000, instructions: 'audio ctx' });

  // run-a chunk "1" then run-b chunk "1": real servers restart chunk_id at 1 for every run.
  mock.injectAudio({ chunkId: '1', runId: 'run-a', turnId: '1', pcm: Buffer.alloc(480, 0x11) });
  const a1 = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-a' && a.chunkId === '1' });
  assert.equal(a1.turnId, '1');
  mock.injectAudio({ chunkId: '1', runId: 'run-b', turnId: '2', pcm: Buffer.alloc(480, 0x22) });
  const b1 = await rec.waitFor('audio', { pred: (a) => a.runId === 'run-b' && a.chunkId === '1' });
  assert.equal(b1.turnId, '2');

  // Receipts resolve the context of the right run (composite key, not chunk_id alone).
  assert.equal(conn.sendPlaybackCompleted('1', { runId: 'run-a' }), true);
  await eventually(() => mock.received('playback.chunk.completed').length === 1);
  assert.deepEqual(mock.received('playback.chunk.completed')[0].frame, {
    action: 'playback.chunk.completed',
    chunk_id: '1',
    run_id: 'run-a',
    turn_id: '1',
  });
  assert.equal(conn.sendPlaybackCompleted('1', { runId: 'run-b' }), true);
  await eventually(() => mock.received('playback.chunk.completed').length === 2);
  assert.deepEqual(mock.received('playback.chunk.completed')[1].frame, {
    action: 'playback.chunk.completed',
    chunk_id: '1',
    run_id: 'run-b',
    turn_id: '2',
  });
  assert.equal(conn.sendPlaybackCompleted('1'), true);
  await eventually(() => mock.received('playback.chunk.completed').length === 3);
  assert.deepEqual(mock.received('playback.chunk.completed')[2].frame, {
    action: 'playback.chunk.completed',
    chunk_id: '1',
    run_id: 'run-b',
    turn_id: '2',
  });

  // Context-only (no binary) must not shift the pairing of the next context+binary.
  mock.injectFrame('response.audio.context', { chunk_id: '1', run_id: 'run-orphan', turn_id: '9' });
  mock.injectAudio({ chunkId: '1', runId: 'run-next', turnId: '4', pcm: Buffer.alloc(480, 0x33) });
  const next = await rec.waitFor('audio', { pred: (a) => a.data.length === 480 && a.data[0] === 0x33 });
  assert.equal(next.runId, 'run-next');
  assert.equal(next.turnId, '4');
  assert.equal(next.context.runId, 'run-next');

  // Context-only then done for that run clears the pending context: a bare binary has no correlation.
  mock.injectFrame('response.audio.context', { chunk_id: '7', run_id: 'run-gone', turn_id: '8' });
  mock.injectFrame('response.audio.done', { run_id: 'run-gone', turn_id: '8' });
  await rec.waitFor('audio-done', { pred: (d) => d.runId === 'run-gone' });
  mock.injectBinary(Buffer.alloc(960, 0x44));
  const orphanBinary = await rec.waitFor('audio', { pred: (a) => a.data.length === 960 && a.data[0] === 0x44 });
  assert.equal(orphanBinary.chunkId, undefined);
  assert.equal(orphanBinary.runId, undefined);
  assert.equal(orphanBinary.context, undefined);

  // stop/done clear old lookup contexts: receipts after stop fall back to meta only (no stale turn_id).
  mock.injectAudio({ chunkId: '3', runId: 'run-c', turnId: '5', pcm: Buffer.alloc(480, 0x55) });
  await rec.waitFor('audio', { pred: (a) => a.runId === 'run-c' });
  mock.injectFrame('response.audio.stop', { run_id: 'run-c', turn_id: '5', reason: 'user_interrupted' });
  await rec.waitFor('audio-stop', { pred: (s) => s.runId === 'run-c' });
  assert.equal(conn.sendPlaybackCompleted('3', { runId: 'run-c' }), true);
  await eventually(() => mock.received('playback.chunk.completed').length === 4);
  assert.deepEqual(mock.received('playback.chunk.completed')[3].frame, {
    action: 'playback.chunk.completed',
    chunk_id: '3',
    run_id: 'run-c',
  });
  assert.equal(conn.sendPlaybackRunCompleted('run-c'), true);
  await eventually(() => mock.received('playback.completed').length === 1);
  assert.deepEqual(mock.received('playback.completed')[0].frame, { action: 'playback.completed', run_id: 'run-c' });
});

test('M16 uplink audio validates PCM16 alignment/frame length and sheds frames at the bufferedAmount high-water mark', async (t) => {
  const { mock, conn, rec } = await setup(t, {}, { maxBufferedAudioBytes: 2048 });
  await conn.connect();
  const ws = conn.currentSocket.ws;

  // Invalid frames never reach the wire.
  assert.equal(conn.sendAudioFrame(Buffer.alloc(0)), false, 'empty frame rejected');
  assert.equal(conn.sendAudioFrame(Buffer.alloc(1)), false, 'odd byte length rejected');
  assert.equal(conn.sendAudioFrame(Buffer.alloc(641)), false, 'odd byte length rejected');
  assert.equal(conn.sendAudioFrame(Buffer.alloc(MAX_UPLINK_AUDIO_FRAME_BYTES + 2)), false, 'oversized frame rejected');
  assert.equal(conn.sendAudioFrame('not-a-buffer'), false);
  assert.equal(conn.sendAudioFrame(null), false);
  await delay(30);
  assert.equal(mock.state.connections[0].binaries.length, 0);

  // Both documented frame sizes (640 = 20 ms, 1024 = 512 samples @ 16 kHz) are accepted.
  assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 1)), true);
  assert.equal(conn.sendAudioFrame(Buffer.alloc(1024, 2)), true);
  await eventually(() => mock.state.connections[0].binaries.length === 2);
  assert.equal(mock.state.connections[0].binaries[0].bytes, 640);
  assert.equal(mock.state.connections[0].binaries[1].bytes, 1024);

  // Slow WS: bufferedAmount above the high-water mark sheds frames (false; nothing queued/sent).
  Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => 4096 });
  try {
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 7)), false, 'shed above high-water mark');
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 7)), false);
    await delay(30);
    assert.equal(mock.state.connections[0].binaries.length, 2, 'shed frames must not be sent or queued');
    // Back below the high-water mark -> sending resumes.
    Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => 1024 });
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 8)), true);
    await eventually(() => mock.state.connections[0].binaries.length === 3);
    assert.equal(mock.state.connections[0].binaries[2].bytes, 640);
  } finally {
    delete ws.bufferedAmount;
  }
  assert.equal(rec.count('error'), 0);
});

test('M16 application pong is accepted only when it echoes the timestamp of the outstanding ping', async (t) => {
  const { mock, conn, rec } = await setup(
    t,
    {},
    { heartbeatIntervalMs: 60, heartbeatTimeoutMs: 200, initialBackoffMs: 30, maxBackoffMs: 70 },
  );
  mock.setPongEnabled(false);
  await conn.connect();
  await eventually(() => mock.received('ping').length >= 1);
  const ping = mock.received('ping')[0].frame;
  assert.equal(typeof ping.timestamp, 'number');

  // Forged / unsolicited pong with a different (or missing) timestamp must not clear the timer or emit pong.
  mock.injectFrame('pong', { client_timestamp: ping.timestamp - 1, server_recv_timestamp: Date.now() });
  mock.injectFrame('pong', { client_timestamp: ping.timestamp + 1 });
  mock.injectFrame('pong', {});
  await delay(30);
  assert.equal(rec.count('pong'), 0, 'mismatched pong must not be emitted');
  assert.equal(
    rec.payloads('error').filter((e) => !(e.kind === 'heartbeat-timeout' && e.code === 'pong_timeout')).length,
    0,
    'no unrelated error may be emitted',
  );

  const timeout = await rec.waitFor('error', {
    pred: (e) => e.kind === 'heartbeat-timeout' && e.code === 'pong_timeout',
    timeout: 1500,
  });
  assert.equal(timeout.recoverable, true);

  // Reconnect works; real matching pongs are accepted again on the new socket.
  mock.setPongEnabled(true);
  const re = await rec.waitFor('reconnected', { timeout: 3000 });
  assert.deepEqual(re, { sessionId: 'sess-A-0001', sameSession: true });
  const pong = await rec.waitFor('pong', { timeout: 1500 });
  assert.equal(typeof pong.rttMs, 'number');
  assert.ok(pong.rttMs >= 0 && pong.rttMs < 1000);
  assert.equal(rec.count('fatal'), 0);
});

// ---------------------------------------------------------------------------
// Low: non-101 HTTP response timeouts / body cap / 3xx classification
// ---------------------------------------------------------------------------

test('Low unexpected 3xx upgrade response is a permanent http failure (redirect_not_allowed) and is never retried', async (t) => {
  const server = createServer((req, res) => res.end());
  let upgrades = 0;
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    const body = 'Moved Permanently';
    socket.end(
      `HTTP/1.1 302 Found\r\nLocation: ws://127.0.0.1:1/other\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const conn = new MossConnection({
    url: `ws://127.0.0.1:${port}/v1/realtime`,
    apiKey: API_KEY,
    userId: USER,
    heartbeatIntervalMs: 0,
    initialBackoffMs: 20,
    maxBackoffMs: 40,
  });
  const rec = createRecorder(conn);
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.code === 'redirect_not_allowed');
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'http');
  assert.equal(fatal.status, 302);
  assert.equal(fatal.recoverable, false);
  assert.equal(conn.state, 'closed');
  await delay(140);
  assert.equal(upgrades, 1, '3xx must not be retried as a recoverable network failure');
  assert.equal(rec.count('rate-limited'), 0);
});

test('Low oversized non-101 error body is capped: fatal 401 finishes quickly with bounded message/raw', async (t) => {
  const server = createServer((req, res) => res.end());
  const sockets = new Set();
  let upgrades = 0;
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {
      /* ignore */
    });
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n');
    const chunk = Buffer.alloc(8192, 0x41); // 8 KiB of 'A', never ending
    const block = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
    const timer = setInterval(() => {
      try {
        socket.write(block);
      } catch {
        clearInterval(timer);
      }
    }, 1);
    socket.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const conn = new MossConnection({
    url: `ws://127.0.0.1:${port}/v1/realtime`,
    apiKey: API_KEY,
    userId: USER,
    heartbeatIntervalMs: 0,
    connectTimeoutMs: 5000,
    initialBackoffMs: 30,
  });
  const rec = createRecorder(conn);
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const started = Date.now();
  await assert.rejects(conn.connect(), (err) => err instanceof MossConnectionError && err.code === 'http_401');
  const elapsed = Date.now() - started;
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'auth');
  assert.equal(fatal.status, 401);
  assert.equal(fatal.recoverable, false);
  assert.ok(elapsed < 2000, `body cap must finish without waiting for the endless body (elapsed ${elapsed}ms)`);
  assert.ok(fatal.message.length <= 240, `message must stay bounded (length ${fatal.message.length})`);
  assert.ok(JSON.stringify(fatal.raw).length < 2000, `raw must stay bounded (length ${JSON.stringify(fatal.raw).length})`);
  assert.equal(JSON.stringify(fatal).includes('A'.repeat(1000)), false);
  assert.equal(conn.state, 'closed');
  await delay(80);
  assert.equal(upgrades, 1);
});

test('Low non-101 response whose body never ends times out by connectTimeoutMs and 5xx is retried as recoverable', async (t) => {
  const server = createServer((req, res) => res.end());
  const sockets = new Set();
  let upgrades = 0;
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {
      /* ignore */
    });
    // Headers only; the declared body never arrives.
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const conn = new MossConnection({
    url: `ws://127.0.0.1:${port}/v1/realtime`,
    apiKey: API_KEY,
    userId: USER,
    heartbeatIntervalMs: 0,
    connectTimeoutMs: 80,
    attachTimeoutMs: 500,
    initialBackoffMs: 60,
    maxBackoffMs: 120,
  });
  const rec = createRecorder(conn);
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const connectP = conn.connect();
  connectP.catch(() => {});
  const started = Date.now();
  const err = await rec.waitFor('error', { pred: (e) => e.status === 503 && e.kind === 'network', timeout: 1500 });
  const elapsed = Date.now() - started;
  assert.equal(err.recoverable, true);
  assert.equal(err.status, 503);
  assert.ok(err.message.includes('timed out'), `message=${err.message}`);
  assert.ok(err.message.includes('80ms'), `message=${err.message}`);
  assert.ok(elapsed < 1200, `hung body must time out promptly (elapsed ${elapsed}ms)`);
  // 5xx is transient -> scheduled retry reaches the server again.
  await eventually(() => upgrades >= 2, { timeout: 2000 });
  const result = await conn.close();
  assert.equal(result.graceful, false);
  assert.equal(result.sessionClosed, false);
  await assert.rejects(connectP, (e) => e instanceof MossConnectionError && e.code === 'closed');
  assert.equal(conn.state, 'closed');
  assert.equal(rec.count('fatal'), 0);
});

// ---------------------------------------------------------------------------
// Low: close() while CONNECTING / CLOSING
// ---------------------------------------------------------------------------

test('Low close() while CONNECTING terminates the handshake and reports forced=true', async (t) => {
  const sockets = new Set();
  const server = createNetServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {
      /* ignore */
    });
    // Accept TCP but never answer the HTTP upgrade handshake.
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const conn = new MossConnection({
    url: `ws://127.0.0.1:${port}/v1/realtime`,
    apiKey: API_KEY,
    userId: USER,
    heartbeatIntervalMs: 0,
    connectTimeoutMs: 5000,
    attachTimeoutMs: 1000,
    closeTimeoutMs: 200,
    initialBackoffMs: 30,
  });
  const rec = createRecorder(conn);
  t.after(async () => {
    try {
      await conn.dispose();
    } catch {
      /* ignore */
    }
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const connectP = conn.connect();
  connectP.catch(() => {});
  await eventually(() => conn.state === 'connecting' && conn.currentSocket !== null);
  await delay(20);
  assert.equal(conn.currentSocket.ws.readyState, 0, 'socket is still CONNECTING');
  const started = Date.now();
  const result = await conn.close();
  const elapsed = Date.now() - started;
  assert.equal(result.graceful, false);
  assert.equal(result.sessionClosed, false);
  assert.equal(result.forced, true, 'CONNECTING cannot close gracefully; terminate is forced');
  assert.ok(elapsed < 1000, `close() must not wait for the attach/close budget (elapsed ${elapsed}ms)`);
  assert.equal(conn.state, 'closed');
  await assert.rejects(connectP, (err) => err instanceof MossConnectionError && err.code === 'closed');
  assert.equal(rec.count('fatal'), 0);
  await delay(60);
  assert.equal(rec.count('reconnected'), 0);
  assert.equal(rec.count('session-attached'), 0);
});

test('Low close() while CLOSING waits the close budget then force-terminates and reports forced=true', async (t) => {
  const { mock, conn, rec } = await setup(t, {}, { closeTimeoutMs: 120, initialBackoffMs: 30 });
  await conn.connect();
  const serverWs = mock.activeConnection.ws;
  const clientWs = conn.currentSocket.ws;
  // Pause the server side so it cannot complete the closing handshake.
  serverWs._socket.pause();
  t.after(() => {
    try {
      serverWs._socket.resume();
    } catch {
      /* ignore */
    }
  });
  try {
    clientWs.close(1000);
    await eventually(() => clientWs.readyState === 2, { timeout: 1000 }); // CLOSING
    const started = Date.now();
    const result = await conn.close();
    const elapsed = Date.now() - started;
    assert.equal(result.graceful, false);
    assert.equal(result.sessionClosed, false);
    assert.equal(result.forced, true);
    assert.ok(elapsed >= 80, `must give the closing handshake the budget (elapsed ${elapsed}ms)`);
    assert.ok(elapsed < 1200, `must not hang (elapsed ${elapsed}ms)`);
    assert.equal(conn.state, 'closed');
    assert.equal(clientWs.readyState, 3, 'socket must be terminated after the budget');
    assert.equal(mock.received('session.close').length, 0, 'CLOSING socket cannot send session.close');
    assert.equal(rec.count('fatal'), 0);
  } finally {
    try {
      serverWs._socket.resume();
    } catch {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------------------
// P13/P13b: configure({voiceId}) + change_voice reply matching + greeting primitive
// ---------------------------------------------------------------------------

test('P13 configure({voiceId}): change_voice is sent AFTER session.update + media.configure with {voice_name:<id>} and all four success reply shapes resolve voice.applied=true', async (t) => {
  const VOICE = '6f3112a5-f0b0-48f1-8d96-0fd65b334beb';
  const cases = [
    { label: 'voice_changed {name:<id>} (real service, probe P13)', mockOptions: { voiceSuccessAction: 'voice_changed', voiceSuccessEcho: 'name' } },
    { label: 'voice.changed {voice_name:<id>}', mockOptions: { voiceSuccessAction: 'voice.changed', voiceSuccessEcho: 'voice_name' } },
    { label: 'voice.updated (no echo field, empty error)', mockOptions: { voiceSuccessAction: 'voice.updated', voiceSuccessEcho: 'none' } },
    { label: 'session.updated {name:<id>} variant', mockOptions: { voiceSuccessAction: 'session.updated', voiceSuccessEcho: 'name' } },
  ];
  for (const entry of cases) {
    const { mock, conn } = await setup(t, { availableVoices: [VOICE], ...entry.mockOptions });
    await conn.connect();
    const res = await conn.configure({ instructions: 'hi', voiceId: `  ${VOICE}  ` });
    assert.equal(res.updatedSession, true, entry.label);
    assert.ok(res.voice, entry.label);
    assert.equal(res.voice.applied, true, `${entry.label}: ${JSON.stringify(res.voice)}`);
    assert.equal(res.voice.requestedVoiceId, VOICE, entry.label);
    assert.equal(res.voice.code, undefined, entry.label);
    const order = mock.state.events
      .filter((e) => e.dir === 'recv' && ['session.update', 'media.configure', 'change_voice'].includes(e.action))
      .map((e) => e.action);
    assert.deepEqual(order, ['session.update', 'media.configure', 'change_voice'], entry.label);
    assert.equal(mock.received('change_voice').length, 1, entry.label);
    assert.deepEqual(mock.received('change_voice')[0].frame, { action: 'change_voice', voice_name: VOICE }, entry.label);
  }
});

test('P13 configure({voiceId}) reply matching: a mismatched voice echo is ignored (still waits), the matching {name:<id>} echo completes; a wrong echo never resolves', async (t) => {
  const VOICE = 'voice-tian';
  const { mock, conn } = await setup(t, { availableVoices: [VOICE], delays: { voice: 5000 } }, { voiceTimeoutMs: 2500 });
  await conn.connect();
  let settled = false;
  const pending = conn.configure({ replyLanguage: 'zh', voiceId: VOICE }).then((result) => {
    settled = true;
    return result;
  });
  await eventually(() => mock.received('change_voice').length === 1);
  mock.injectFrame('voice_changed', { name: 'other-voice' });
  mock.injectFrame('voice_changed', { voice_name: 'other-voice' });
  mock.injectFrame('voice.updated', { voice_name: 'another' });
  await delay(40);
  assert.equal(settled, false, 'mismatched voice echoes must not complete the active change_voice round-trip');
  mock.injectFrame('voice_changed', { name: VOICE });
  const res = await pending;
  assert.equal(settled, true);
  assert.equal(res.voice.applied, true);
  assert.equal(res.voice.requestedVoiceId, VOICE);
});

test('P13 configure({voiceId}) rejection: voice_unavailable degrades to the official default voice (configure still resolves, socket stays attached) and the same voice is not retried on this connection', async (t) => {
  const { mock, conn } = await setup(t, { availableVoices: ['good'] });
  await conn.connect();
  const res = await conn.configure({ replyLanguage: 'zh', voiceId: 'bad' });
  assert.equal(res.updatedSession, true);
  assert.equal(res.voice.applied, false);
  assert.equal(res.voice.requestedVoiceId, 'bad');
  assert.equal(res.voice.code, 'voice_unavailable');
  assert.match(res.voice.message, /音色不可用/);
  assert.equal(res.voice.skipped, undefined);
  assert.equal(mock.received('change_voice').length, 1);
  assert.equal(mock.received('change_voice')[0].frame.voice_name, 'bad');
  assert.equal(conn.state, 'attached', 'rejected voice must not kill the connection');
  assert.equal(mock.state.upgrades.length, 1, 'no reconnect happened');

  // A later configure() on the same connection (what reconfigureAfterReconnect does): no retry, degraded result again.
  const res2 = await conn.configure({ replyLanguage: 'zh', voiceId: 'bad' });
  assert.equal(res2.voice.applied, false);
  assert.equal(res2.voice.skipped, true);
  assert.equal(res2.voice.code, 'voice_unavailable');
  assert.match(res2.voice.message, /音色不可用/);
  assert.equal(mock.received('change_voice').length, 1, 'server-rejected voice is terminal for this connection: never retried');
  assert.equal(mock.received('media.configure').length, 2, 'session/media configure still runs normally');

  // A different valid voice still works on the same connection.
  const res3 = await conn.configure({ voiceId: 'good' });
  assert.equal(res3.voice.applied, true);
  assert.equal(mock.received('change_voice').length, 2);
  assert.equal(mock.received('change_voice')[1].frame.voice_name, 'good');
});

test('P13 configure({voiceId}) validation: blank sends no change_voice; non-string / control chars / >128 code points are rejected before any frame; exactly 128 code points is accepted', async (t) => {
  const MAX_VOICE = 'v'.repeat(128);
  const { mock, conn } = await setup(t, { availableVoices: [MAX_VOICE] });
  await conn.connect();
  const rejectsWith = (promise, code) => assert.rejects(promise, (err) => err instanceof MossValidationError && err.code === code);
  await rejectsWith(conn.configure({ instructions: 'x', voiceId: 123 }), 'INVALID_VOICE_ID');
  await rejectsWith(conn.configure({ instructions: 'x', voiceId: 'v'.repeat(129) }), 'INVALID_VOICE_ID');
  await rejectsWith(conn.configure({ instructions: 'x', voiceId: '😀'.repeat(129) }), 'INVALID_VOICE_ID');
  await rejectsWith(conn.configure({ instructions: 'x', voiceId: 'ab\u0000cd' }), 'INVALID_VOICE_ID');
  await rejectsWith(conn.configure({ instructions: 'x', voiceId: 'ab\ncd' }), 'INVALID_VOICE_ID');
  await delay(30);
  assert.equal(mock.received('session.update').length, 0, 'invalid voiceId rejects locally before session.update');
  assert.equal(mock.received('media.configure').length, 0);
  assert.equal(mock.received('change_voice').length, 0);

  const blank = await conn.configure({ replyLanguage: 'zh', voiceId: '   ' });
  assert.equal(blank.voice, undefined);
  assert.equal(mock.received('change_voice').length, 0, 'whitespace-only voiceId = official default: no frame');
  const empty = await conn.configure({ voiceId: '' });
  assert.equal(empty.voice, undefined);
  assert.equal(mock.received('change_voice').length, 0, 'empty voiceId = official default: no frame');

  const ok = await conn.configure({ voiceId: `  ${MAX_VOICE}  ` });
  assert.equal(ok.voice.applied, true);
  assert.equal(ok.voice.requestedVoiceId, MAX_VOICE);
  assert.equal(mock.received('change_voice').length, 1);
  assert.equal(mock.received('change_voice')[0].frame.voice_name, MAX_VOICE);
});

test('P13b sendStandaloneCommentary: unbound session.commentary.append (no delegation_id) is accepted and acked; detached / empty / over-long input returns false without sending', async (t) => {
  const { mock, conn, rec } = await setup(t);
  assert.equal(conn.sendStandaloneCommentary('语音已接通'), false, 'not attached -> false');
  await conn.connect();
  assert.equal(conn.sendStandaloneCommentary('   '), false);
  assert.equal(conn.sendStandaloneCommentary('好'.repeat(2001)), false, 'over the 2000 code point append limit -> false');
  assert.equal(mock.received('session.commentary.append').length, 0);
  assert.equal(conn.sendStandaloneCommentary('语音已接通，请简短向用户打个招呼。'), true);
  await eventually(() => mock.received('session.commentary.append').length === 1);
  const frame = mock.received('session.commentary.append')[0].frame;
  assert.equal(frame.action, 'session.commentary.append');
  assert.equal(frame.status, 'in_progress');
  assert.equal(frame.content, '语音已接通，请简短向用户打个招呼。');
  assert.equal('delegation_id' in frame, false, 'standalone commentary carries no delegation_id');
  assert.match(frame.event_id, /^evt_/);
  await rec.waitFor('frame', {
    pred: (f) => f.action === 'session.commentary.appended' && !!f.data && f.data.client_event_id === frame.event_id,
    timeout: 2000,
  });
  // The standalone frame is not tracked as a delegation append and does not disturb control round-trips.
  assert.equal((await conn.configure({ replyLanguage: 'zh' })).updatedSession, true);
});

// ---------------------------------------------------------------------------
// P15: media.output.configure (speechRate / volumeDb / deliveryLeadMs)
// ---------------------------------------------------------------------------

test('P15 configure output: media.output.configure is sent AFTER media.configured, with protocol keys speed/volume_db/delivery_lead_ms, before change_voice; result.output carries the cumulative echo', async (t) => {
  const { mock, conn } = await setup(t, { availableVoices: ['voice-a'] }, { initialBackoffMs: 40 });
  await conn.connect();
  const res = await conn.configure({
    instructions: 'hi',
    speechRate: 1.1,
    volumeDb: -3,
    deliveryLeadMs: 500,
    voiceId: 'voice-a',
  });
  assert.equal(res.updatedSession, true);
  assert.ok(res.output, 'output result present when at least one field is requested');
  assert.equal(res.output.applied, true);
  assert.equal(res.output.speed, 1.1);
  assert.equal(res.output.volumeDb, -3);
  assert.equal(res.output.deliveryLeadMs, 500);
  assert.deepEqual(res.output.raw, { speed: 1.1, volume_db: -3, delivery_lead_ms: 500 });
  assert.equal(res.output.code, undefined);
  assert.equal(res.output.skipped, undefined);
  assert.equal(res.voice.applied, true);
  const order = mock.state.events
    .filter((e) => e.dir === 'recv' && ['session.update', 'media.configure', 'media.output.configure', 'change_voice'].includes(e.action))
    .map((e) => e.action);
  assert.deepEqual(order, ['session.update', 'media.configure', 'media.output.configure', 'change_voice']);
  // The ack for the previous step precedes the output frame on the wire.
  const sentActions = mock.state.events
    .filter((e) => ['recv', 'send'].includes(e.dir) && ['media.configure', 'media.configured', 'media.output.configure', 'media.output.configured'].includes(e.action))
    .map((e) => `${e.dir}:${e.action}`);
  assert.deepEqual(sentActions, [
    'recv:media.configure',
    'send:media.configured',
    'recv:media.output.configure',
    'send:media.output.configured',
  ]);
  assert.equal(mock.received('media.output.configure').length, 1);
  assert.deepEqual(mock.received('media.output.configure')[0].frame, {
    action: 'media.output.configure',
    speed: 1.1,
    volume_db: -3,
    delivery_lead_ms: 500,
  });
  // Never folded into media.configure or session.update.
  for (const action of ['session.update', 'media.configure']) {
    const frame = mock.received(action)[0].frame;
    assert.equal('speechRate' in frame, false);
    assert.equal('volumeDb' in frame, false);
    assert.equal('deliveryLeadMs' in frame, false);
    assert.equal('speed' in frame, false);
    assert.equal('volume_db' in frame, false);
    assert.equal('delivery_lead_ms' in frame, false);
    if (action === 'session.update') {
      for (const key of ['speechRate', 'volumeDb', 'deliveryLeadMs', 'speed', 'volume_db', 'delivery_lead_ms']) {
        assert.equal(key in frame.session, false, `${key} must not be in session.update`);
      }
    }
  }
  assert.equal(conn.state, 'attached');
});

test('P15 configure output: all three omitted/undefined sends NO media.output.configure frame and no output result', async (t) => {
  const { mock, conn } = await setup(t);
  await conn.connect();
  const res = await conn.configure({ replyLanguage: 'zh' });
  assert.equal(res.updatedSession, true);
  assert.equal(res.output, undefined);
  assert.equal(mock.received('media.output.configure').length, 0);
  // Explicit undefined values behave like omitted fields.
  const res2 = await conn.configure({ instructions: 'x', speechRate: undefined, volumeDb: undefined, deliveryLeadMs: undefined });
  assert.equal(res2.output, undefined);
  assert.equal(mock.received('media.output.configure').length, 0);
  // Later configure() without output fields also stays silent (no stale resend from the connection layer).
  await conn.configure({ speechRate: 1.2 });
  assert.equal(mock.received('media.output.configure').length, 1);
  await conn.configure({});
  assert.equal(mock.received('media.output.configure').length, 1);
});

test('P15 configure output: partial fields put ONLY those protocol keys in the frame; the reply echoes CUMULATIVE effective values and is parsed into output', async (t) => {
  const { mock, conn } = await setup(t);
  await conn.connect();
  // 1) speed only
  const r1 = await conn.configure({ speechRate: 1.2 });
  assert.deepEqual(mock.received('media.output.configure')[0].frame, { action: 'media.output.configure', speed: 1.2 });
  assert.deepEqual(
    { applied: r1.output.applied, speed: r1.output.speed, volumeDb: r1.output.volumeDb, deliveryLeadMs: r1.output.deliveryLeadMs },
    { applied: true, speed: 1.2, volumeDb: 0, deliveryLeadMs: 2000 },
    'server defaults for fields not sent are echoed and exposed',
  );
  // 2) volume only -> speed keeps the previous cumulative value
  const r2 = await conn.configure({ volumeDb: -3 });
  assert.deepEqual(mock.received('media.output.configure')[1].frame, { action: 'media.output.configure', volume_db: -3 });
  assert.deepEqual(
    { applied: r2.output.applied, speed: r2.output.speed, volumeDb: r2.output.volumeDb, deliveryLeadMs: r2.output.deliveryLeadMs },
    { applied: true, speed: 1.2, volumeDb: -3, deliveryLeadMs: 2000 },
  );
  // 3) lead only -> other two keep their cumulative values
  const r3 = await conn.configure({ deliveryLeadMs: 800 });
  assert.deepEqual(mock.received('media.output.configure')[2].frame, { action: 'media.output.configure', delivery_lead_ms: 800 });
  assert.deepEqual(
    { applied: r3.output.applied, speed: r3.output.speed, volumeDb: r3.output.volumeDb, deliveryLeadMs: r3.output.deliveryLeadMs },
    { applied: true, speed: 1.2, volumeDb: -3, deliveryLeadMs: 800 },
  );
  assert.deepEqual(r3.output.raw, { speed: 1.2, volume_db: -3, delivery_lead_ms: 800 });
  // 4) two of three -> exactly those two keys, no third
  const r4 = await conn.configure({ speechRate: 0.9, deliveryLeadMs: 300.5 });
  const frame4 = mock.received('media.output.configure')[3].frame;
  assert.deepEqual(frame4, { action: 'media.output.configure', speed: 0.9, delivery_lead_ms: 300.5 });
  assert.equal('volume_db' in frame4, false);
  assert.equal(r4.output.volumeDb, -3, 'cumulative volume stays at the server-side value');
  assert.equal(r4.output.speed, 0.9);
  assert.equal(r4.output.deliveryLeadMs, 300.5);
});

test('P15 configure output local validation: out-of-range / non-number values reject with MossValidationError BEFORE any frame; measured closed-range endpoints and fractions are accepted', async (t) => {
  const { mock, conn } = await setup(t);
  await conn.connect();
  const rejects = (promise, code) => assert.rejects(promise, (err) => err instanceof MossValidationError && err.code === code);
  // speed: 0.5..1.5
  await rejects(conn.configure({ instructions: 'x', speechRate: 0.4999 }), 'INVALID_SPEECH_RATE');
  await rejects(conn.configure({ instructions: 'x', speechRate: 0.1 }), 'INVALID_SPEECH_RATE');
  await rejects(conn.configure({ instructions: 'x', speechRate: 1.5001 }), 'INVALID_SPEECH_RATE');
  await rejects(conn.configure({ instructions: 'x', speechRate: NaN }), 'INVALID_SPEECH_RATE');
  await rejects(conn.configure({ instructions: 'x', speechRate: Infinity }), 'INVALID_SPEECH_RATE');
  await rejects(conn.configure({ instructions: 'x', speechRate: '1.1' }), 'INVALID_SPEECH_RATE');
  // volume_db: -20..16
  await rejects(conn.configure({ instructions: 'x', volumeDb: -20.0001 }), 'INVALID_VOLUME_DB');
  await rejects(conn.configure({ instructions: 'x', volumeDb: 16.0001 }), 'INVALID_VOLUME_DB');
  await rejects(conn.configure({ instructions: 'x', volumeDb: NaN }), 'INVALID_VOLUME_DB');
  await rejects(conn.configure({ instructions: 'x', volumeDb: '-3' }), 'INVALID_VOLUME_DB');
  // delivery_lead_ms: 300..10000 (the old M0 mistake 50 must never reach the wire)
  await rejects(conn.configure({ instructions: 'x', deliveryLeadMs: 50 }), 'INVALID_DELIVERY_LEAD_MS');
  await rejects(conn.configure({ instructions: 'x', deliveryLeadMs: 299.9999 }), 'INVALID_DELIVERY_LEAD_MS');
  await rejects(conn.configure({ instructions: 'x', deliveryLeadMs: 10000.0001 }), 'INVALID_DELIVERY_LEAD_MS');
  await rejects(conn.configure({ instructions: 'x', deliveryLeadMs: NaN }), 'INVALID_DELIVERY_LEAD_MS');
  // One bad field rejects the whole configure before even session.update is sent.
  await rejects(conn.configure({ instructions: 'x', speechRate: 1.1, volumeDb: -3, deliveryLeadMs: 50 }), 'INVALID_DELIVERY_LEAD_MS');
  await delay(30);
  assert.equal(mock.received('session.update').length, 0, 'nothing is sent on local validation failure');
  assert.equal(mock.received('media.configure').length, 0);
  assert.equal(mock.received('media.output.configure').length, 0);
  assert.equal(conn.state, 'attached');

  // Accepted endpoints / fractions from probe P15.
  const low = await conn.configure({ speechRate: 0.5, volumeDb: -20, deliveryLeadMs: 300 });
  assert.equal(low.output.applied, true);
  assert.equal(low.output.speed, 0.5);
  assert.equal(low.output.volumeDb, -20);
  assert.equal(low.output.deliveryLeadMs, 300);
  const high = await conn.configure({ speechRate: 1.5, volumeDb: 16, deliveryLeadMs: 10000 });
  assert.equal(high.output.applied, true);
  assert.equal(high.output.speed, 1.5);
  assert.equal(high.output.volumeDb, 16);
  assert.equal(high.output.deliveryLeadMs, 10000);
  const fractional = await conn.configure({ speechRate: 1.05, volumeDb: -3.5, deliveryLeadMs: 300.5 });
  assert.equal(fractional.output.applied, true);
  assert.equal(fractional.output.speed, 1.05);
  assert.equal(fractional.output.volumeDb, -3.5);
  assert.equal(fractional.output.deliveryLeadMs, 300.5);
});

test('P15 configure output server rejection: configure resolves with output.applied=false + code/message (socket stays attached), the same tuple is terminal for this connection, voice still applies, a changed tuple is sent again', async (t) => {
  const { mock, conn } = await setup(t, { availableVoices: ['voice-a'] });
  await conn.connect();
  mock.settings.outputError = 'invalid_public_request';
  const res = await conn.configure({ replyLanguage: 'zh', speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800, voiceId: 'voice-a' });
  assert.equal(res.updatedSession, true);
  assert.ok(res.output);
  assert.equal(res.output.applied, false);
  assert.equal(res.output.code, 'invalid_public_request');
  assert.match(res.output.message, /invalid or unsupported request/);
  assert.equal(res.output.speed, undefined);
  assert.equal(res.output.skipped, undefined);
  assert.equal(res.voice.applied, true, 'a rejected output tuple must not prevent change_voice');
  assert.equal(conn.state, 'attached', 'rejected audio output must not kill the connection');
  assert.equal(mock.state.upgrades.length, 1, 'no reconnect happened');
  assert.equal(mock.received('media.output.configure').length, 1);
  assert.deepEqual(mock.received('media.output.configure')[0].frame, {
    action: 'media.output.configure',
    speed: 1.2,
    volume_db: -3,
    delivery_lead_ms: 800,
  });

  // Same tuple again on this connection -> skipped without another frame.
  const res2 = await conn.configure({ replyLanguage: 'zh', speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800 });
  assert.equal(res2.output.applied, false);
  assert.equal(res2.output.skipped, true);
  assert.equal(res2.output.code, 'invalid_public_request');
  assert.equal(mock.received('media.output.configure').length, 1, 'server rejection is terminal for the tuple: never retried');
  assert.equal(mock.received('media.configure').length, 2, 'session/media configure still runs normally');

  // A different tuple is tried fresh (user changed the setting) and can succeed.
  mock.settings.outputError = null;
  const res3 = await conn.configure({ speechRate: 1.0 });
  assert.equal(res3.output.applied, true);
  assert.equal(res3.output.speed, 1.0);
  assert.equal(mock.received('media.output.configure').length, 2);
  assert.deepEqual(mock.received('media.output.configure')[1].frame, { action: 'media.output.configure', speed: 1.0 });
});

test('P15 configure output timeout: first timeout retries at most once after reconnect, the second failure is terminal (no further frames, no reconnect storm)', async (t) => {
  const { mock, conn, rec } = await setup(t, { delays: { mediaOutput: 5000 } }, { initialBackoffMs: 40 });
  await conn.connect();
  // First attempt times out; configure() still resolves with applied:false.
  let mark = rec.events.length;
  const r1 = await conn.configure({ timeoutMs: 200, speechRate: 1.2 });
  assert.ok(r1.output);
  assert.equal(r1.output.applied, false);
  assert.equal(r1.output.code, 'timeout');
  assert.equal(r1.output.skipped, undefined);
  assert.equal(mock.received('media.output.configure').length, 1);
  await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.equal(conn.state, 'attached');
  // Second attempt (after the automatic reconnect) times out too -> terminal.
  mark = rec.events.length;
  const r2 = await conn.configure({ timeoutMs: 200, speechRate: 1.2 });
  assert.equal(r2.output.applied, false);
  assert.equal(r2.output.code, 'timeout');
  assert.equal(r2.output.skipped, undefined);
  assert.equal(mock.received('media.output.configure').length, 2);
  await rec.waitFor('reconnected', { after: mark, timeout: 3000 });
  assert.equal(conn.state, 'attached');
  // Third configure: skipped, no frame, no timeout, connection stays up.
  const upgradesBefore = mock.state.upgrades.length;
  const r3 = await conn.configure({ timeoutMs: 200, speechRate: 1.2 });
  await delay(120);
  assert.equal(r3.output.applied, false);
  assert.equal(r3.output.skipped, true);
  assert.equal(r3.output.code, 'timeout');
  assert.equal(mock.received('media.output.configure').length, 2, 'terminal after one retry: no third frame');
  assert.equal(mock.state.upgrades.length, upgradesBefore, 'skipped output step causes no reconnect');
  assert.equal(conn.state, 'attached');
  // A different tuple is still allowed on this connection.
  mock.setDelay('mediaOutput', 0);
  const r4 = await conn.configure({ speechRate: 0.8 });
  assert.equal(r4.output.applied, true);
  assert.equal(r4.output.speed, 0.8);
  assert.equal(mock.received('media.output.configure').length, 3);
});

// ---------------------------------------------------------------------------
// Uplink observability: wired logger + counters/timeline/backpressure warns
// ---------------------------------------------------------------------------

test('uplink diagnostics: wired logger emits info state/socket/attach/pause/resume timeline; shed warns are aggregated with frames/bytes→ms; drop categories, bufferedAmount max, callback stats and event ring are tracked', async (t) => {
  const logs = [];
  const logger = {
    debug: (message, meta) => logs.push(['debug', message, meta]),
    info: (message, meta) => logs.push(['info', message, meta]),
    warn: (message, meta) => logs.push(['warn', message, meta]),
    error: (message, meta) => logs.push(['error', message, meta]),
  };
  const { mock, conn, rec } = await setup(t, {}, { logger, maxBufferedAudioBytes: 2048 });
  await conn.connect();

  const info = (needle) => logs.find(([level, message]) => level === 'info' && String(message).includes(needle));
  const shedWarns = () => logs.filter(([level, message]) => level === 'warn' && String(message).includes('uplink audio shed by backpressure'));
  const transition = logs.find(([level, message, meta]) => level === 'info' && String(message).includes('state changed') && meta?.to === 'attached');
  assert.ok(transition, 'state transitions are logged at info level');
  assert.equal(transition[2].to, 'attached');
  assert.equal(['connecting', 'reconnecting'].includes(transition[2].from), true);
  assert.equal(typeof transition[2].at, 'number');
  assert.equal(typeof transition[2].socketId, 'number');
  assert.equal(typeof transition[2].wasAttached, 'boolean');
  const opened = info('socket open');
  assert.ok(opened, 'socket open is logged at info level');
  assert.equal(typeof opened[2].at, 'number');
  assert.equal(typeof opened[2].socketId, 'number');
  const attached = info('session attached');
  assert.ok(attached, 'attach is logged at info level with socketId + attachMs');
  assert.equal(typeof attached[2].attachMs, 'number');
  assert.equal(attached[2].attachMs >= 0, true);

  // session.paused / session.resumed at info with at/reason/paused_ms/idle_timeout_s/wake_policy.
  mock.injectPaused();
  await rec.waitFor('session-paused');
  const paused = info('session.paused');
  assert.ok(paused, 'session.paused is logged at info level');
  assert.equal(typeof paused[2].at, 'number');
  assert.equal(paused[2].reason, 'wait_for_speech');
  assert.equal(paused[2].idle_timeout_s, 30);
  assert.deepEqual(paused[2].wake_policy, { type: 'speech' });
  assert.equal(paused[2].paused_ms, null);
  mock.injectResumed();
  await rec.waitFor('session-resumed');
  const resumed = info('session.resumed');
  assert.ok(resumed, 'session.resumed is logged at info level');
  assert.equal(typeof resumed[2].at, 'number');
  assert.equal(resumed[2].reason, 'client');
  assert.equal(resumed[2].paused_ms, 62);
  let diag = conn.getDiagnostics();
  assert.equal(diag.paused.pauseCount, 1);
  assert.equal(diag.paused.resumeCount, 1);
  assert.equal(diag.paused.lastPausedMs, 62);
  assert.ok(diag.timeline.some((e) => e.kind === 'state' && e.from === 'paused' && e.to === 'attached'));
  assert.ok(diag.timeline.some((e) => e.kind === 'socket_open'));
  assert.ok(diag.timeline.some((e) => e.kind === 'attach' && typeof e.attachMs === 'number'));
  assert.ok(diag.timeline.some((e) => e.kind === 'session_paused' && e.reason === 'wait_for_speech'));
  assert.ok(diag.timeline.some((e) => e.kind === 'session_resumed' && e.paused_ms === 62));
  assert.equal(diag.reconnects.socketAttempts, 1);
  assert.equal(diag.reconnects.attachCount, 1);

  const ws = conn.currentSocket.ws;
  // Invalid frames are categorized and never touch the wire.
  assert.equal(conn.sendAudioFrame(Buffer.alloc(0)), false);
  assert.equal(conn.sendAudioFrame(Buffer.alloc(3)), false);
  assert.equal(conn.sendAudioFrame(Buffer.alloc(MAX_UPLINK_AUDIO_FRAME_BYTES + 2)), false);
  assert.equal(conn.sendAudioFrame('not-a-buffer'), false);
  diag = conn.getDiagnostics();
  assert.equal(diag.invalidFrame, 4);
  assert.equal(diag.attempted, 4);
  assert.equal(diag.sentOk, 0);

  // Backpressure: first shed warns immediately; later sheds within the 1s window accumulate.
  Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => 4096 });
  try {
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 7)), false);
    let warns = shedWarns();
    assert.equal(warns.length, 1, 'first shed warns immediately at warn level (not debug)');
    assert.equal(warns[0][2].windowFrames, 1);
    assert.equal(warns[0][2].windowBytes, 640);
    assert.equal(warns[0][2].windowLostAudioMsEstimate, 20, '640 PCM16 bytes @16kHz mono = 20ms');
    assert.equal(warns[0][2].bytesPerMs, 32);
    assert.equal(warns[0][2].bufferedAmount, 4096);
    assert.equal(warns[0][2].maxBufferedAudioBytes, 2048);
    assert.equal(warns[0][2].socketId, diag.socketId);
    assert.equal(typeof warns[0][2].at, 'undefined');

    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 7)), false);
    assert.equal(shedWarns().length, 1, 'second shed inside the same 1s window is aggregated, not warned again');
    diag = conn.getDiagnostics();
    assert.equal(diag.shedBackpressure, 2);
    assert.equal(diag.sentOk, 0);
    assert.equal(diag.attempted, 6);
    assert.equal(diag.bufferedAmount.max, 4096);
    assert.equal(diag.bufferedAmount.last, 4096);
    assert.equal(diag.shed.totalFrames, 2);
    assert.equal(diag.shed.totalBytes, 1280);
    assert.equal(diag.shed.estimatedLostMs, 40);
    assert.equal(diag.shed.lastBufferedAmount, 4096);
    assert.equal(diag.shed.sample.bufferedAmount, 4096);
    assert.equal(diag.shed.sample.frameBytes, 640);
    assert.equal(diag.shed.sample.estimatedMs, 20);
    assert.equal(diag.shed.sample.state, 'attached');
    assert.equal(diag.shed.windowFrames, 1);
    assert.equal(diag.shed.windowBytes, 640);
    assert.equal(typeof diag.shed.windowStartedAt, 'number');
    assert.equal(diag.shed.continuousCurrentMs >= 0, true);
    assert.equal(diag.shed.continuousMaxMs >= 0, true);
    assert.equal(diag.shed.warnCount, 1);
    assert.equal(diag.events.filter((e) => e.reason === 'shed_backpressure').length, 2);
    for (const event of diag.events.filter((e) => e.reason === 'shed_backpressure')) {
      assert.equal(typeof event.at, 'number');
      assert.equal(event.socketId, diag.socketId);
      assert.equal(event.state, 'attached');
      assert.equal(event.reason, 'shed_backpressure');
      assert.equal(event.bufferedAmount, 4096);
    }

    // After the 1s window, the next shed warns with the aggregate since the last warn (2 frames).
    await delay(1050);
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 7)), false);
    warns = shedWarns();
    assert.equal(warns.length, 2, 'second warn after the 1s aggregation window');
    assert.equal(warns[1][2].windowFrames, 2);
    assert.equal(warns[1][2].windowBytes, 1280);
    assert.equal(warns[1][2].windowLostAudioMsEstimate, 40);
    assert.equal(warns[1][2].totalShedFrames, 3);
    assert.equal(warns[1][2].totalLostAudioMsEstimate, 60);
    assert.equal(warns[1][2].warnCount, 2);

    // Below the high-water mark: sending resumes; the ws.send callback success is counted with latency.
    Object.defineProperty(ws, 'bufferedAmount', { configurable: true, get: () => 1024 });
    assert.equal(conn.sendAudioFrame(Buffer.alloc(640, 8)), true);
    await eventually(() => conn.getDiagnostics().sendCallback.ok >= 1);
    diag = conn.getDiagnostics();
    assert.equal(diag.sentOk, 1);
    assert.equal(diag.attempted, 8);
    assert.equal(diag.shedBackpressure, 3);
    assert.equal(diag.sendCallback.ok, 1);
    assert.equal(diag.sendCallback.error, 0);
    assert.equal(typeof diag.sendCallback.avgLatencyMs, 'number');
    assert.equal(typeof diag.sendCallback.maxLatencyMs, 'number');
    assert.equal(diag.sendCallback.avgLatencyMs >= 0, true);
    assert.equal(diag.shed.continuousCurrentMs, 0, 'a successful send ends the continuous-shed stretch');
  } finally {
    delete ws.bufferedAmount;
  }
  // Info timeline logs never contain the API key.
  assert.equal(JSON.stringify(logs).includes(API_KEY), false);
  assert.equal(JSON.stringify(conn.getDiagnostics()).includes(API_KEY), false);
  await conn.close();
  diag = conn.getDiagnostics();
  assert.equal(diag.state, 'closed');
  assert.ok(diag.timeline.some((e) => e.kind === 'socket_close'));
  assert.equal(diag.reconnects.lastCloseAt !== null, true);
  assert.equal(conn.sendAudioFrame(Buffer.alloc(640)), false);
  assert.equal(conn.getDiagnostics().attempted, 9, 'closed-connection drops are categorized, not silent');
  assert.equal(
    conn.getDiagnostics().notAttached + conn.getDiagnostics().socketClosedOrAbandoned + conn.getDiagnostics().notOpenOrClosing + conn.getDiagnostics().fatal,
    1,
    'the post-close frame is attributed to one closed/fatal bucket',
  );
});

// ---------------------------------------------------------------------------
// Resume rejected -> exactly one fresh-session (session_id:null) fallback
// ---------------------------------------------------------------------------

function makeCollectingLogger(logs) {
  return {
    debug: (message, meta) => logs.push(['debug', message, meta]),
    info: (message, meta) => logs.push(['info', message, meta]),
    warn: (message, meta) => logs.push(['warn', message, meta]),
    error: (message, meta) => logs.push(['error', message, meta]),
  };
}

test('resume rejected by bare 1008 close (no error frame) -> opens a new WS, retries once with session_id:null and attaches fresh', async (t) => {
  const logs = [];
  const { mock, conn, rec } = await setup(
    t,
    {
      sessionId: 'sess-fresh-after-1008',
      // The real service's cross-user resume rejection: NO error frame, only WS close 1008.
      rejectAttach: { onlyWithSessionId: true, sendError: false, closeCode: 1008, closeReason: 'Session request rejected', closeDelayMs: 5 },
    },
    { logger: makeCollectingLogger(logs), initialBackoffMs: 20 },
  );
  const info = await conn.connect('sess-legacy-other-user');
  assert.equal(info.sessionId, 'sess-fresh-after-1008');
  assert.equal(info.requested, null, 'the successful fallback attach requested a brand-new session');
  assert.equal(info.reconnected, false);
  assert.equal(info.sameSession, null);
  assert.equal(conn.sessionId, 'sess-fresh-after-1008');
  assert.equal(conn.state, 'attached');

  const attaches = mock.received('attach_session');
  assert.deepEqual(attaches.map((a) => a.frame.session_id), ['sess-legacy-other-user', null]);
  assert.equal(mock.state.upgrades.length, 2, 'fallback must open a second WS; the rejected socket is never reused');
  assert.equal(mock.state.connections.length, 2);
  assert.equal(rec.count('fatal'), 0);
  assert.equal(rec.count('error'), 0, 'a recovered rejection is diagnostic (warn log), not an upper-layer error');
  assert.equal(rec.count('reconnected'), 0);
  assert.deepEqual(rec.last('session-changed'), { requested: 'sess-legacy-other-user', actual: 'sess-fresh-after-1008' });

  const warn = logs.find(([level, message, meta]) => level === 'warn' && /fresh session/.test(message));
  assert.ok(warn, 'fallback must be logged at warn level');
  assert.equal(warn[2].fromSessionId, 'sess-legacy-other-user');
  assert.equal(warn[2].code, 'invalid_attach_request');
  assert.equal(warn[2].reconnecting, false);
  assert.ok(
    conn.getDiagnostics().timeline.some((e) => e.kind === 'attach_resume_rejected' && e.fromSessionId === 'sess-legacy-other-user' && e.retry === 'fresh_session'),
    'fallback is recorded in the connection timeline',
  );
  await delay(150);
  assert.equal(mock.state.upgrades.length, 2, 'no further retry after the fresh attach succeeded');
  assert.equal(mock.received('attach_session').length, 2);
});

test('resume rejected by attach-stage error frame -> opens a new WS, retries once with session_id:null and attaches fresh', async (t) => {
  const logs = [];
  const { mock, conn, rec } = await setup(
    t,
    {
      sessionId: 'sess-fresh-after-frame',
      rejectAttach: {
        onlyWithSessionId: true,
        code: 'invalid_attach_request',
        message: 'Session request rejected',
        closeCode: 1008,
        closeReason: 'Session request rejected',
        closeDelayMs: 5,
      },
    },
    { logger: makeCollectingLogger(logs), initialBackoffMs: 20 },
  );
  const info = await conn.connect('sess-legacy-other-user');
  assert.equal(info.sessionId, 'sess-fresh-after-frame');
  assert.equal(info.requested, null);
  assert.equal(conn.state, 'attached');

  assert.deepEqual(mock.received('attach_session').map((a) => a.frame.session_id), ['sess-legacy-other-user', null]);
  assert.equal(mock.state.upgrades.length, 2);
  assert.equal(rec.count('fatal'), 0);
  assert.equal(rec.count('error'), 0);
  const warn = logs.find(([level, message, meta]) => level === 'warn' && /fresh session/.test(message));
  assert.ok(warn);
  assert.equal(warn[2].kind, 'attach-rejected');
  await delay(150);
  assert.equal(mock.state.upgrades.length, 2);
  assert.equal(rec.count('fatal'), 0);
});

test('resume rejected AND fresh retry rejected (bare 1008 both times) -> original fatal surfaced with both failures named, exactly two attempts', async (t) => {
  const logs = [];
  const { mock, conn, rec } = await setup(
    t,
    { rejectAttach: { sendError: false, closeCode: 1008, closeReason: 'Session request rejected', closeDelayMs: 5 } },
    { logger: makeCollectingLogger(logs), initialBackoffMs: 20 },
  );
  const connectP = conn.connect('sess-legacy-other-user');
  await assert.rejects(connectP, (err) => {
    assert.ok(err instanceof MossConnectionError);
    assert.equal(err.code, 'invalid_attach_request', 'the original resume rejection code is surfaced');
    assert.equal(err.info?.kind, 'auth');
    assert.equal(err.info?.closeCode, 1008, 'the original close code is surfaced');
    assert.match(err.message, /resume rejected/);
    assert.match(err.message, /invalid_attach_request/);
    assert.match(err.message, /fresh session retry also failed/);
    assert.match(err.message, /Session request rejected/);
    return true;
  });
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'auth');
  assert.equal(fatal.code, 'invalid_attach_request');
  assert.equal(fatal.closeCode, 1008);
  assert.match(fatal.message, /resume rejected/);
  assert.match(fatal.message, /fresh session retry also failed/);
  assert.equal(conn.state, 'closed');
  assert.equal(rec.count('fatal'), 1);

  const attaches = mock.received('attach_session');
  assert.deepEqual(attaches.map((a) => a.frame.session_id), ['sess-legacy-other-user', null]);
  assert.equal(mock.state.upgrades.length, 2);
  assert.equal(mock.state.connections.length, 2);
  assert.equal(mock.state.sessions.size, 0, 'no session was allocated for either rejected attach');
  const warns = logs.filter(([level, message]) => level === 'warn' && /fresh session/.test(message));
  assert.equal(warns.length, 1, 'exactly one fallback was attempted');
  await delay(250);
  assert.equal(mock.state.upgrades.length, 2, 'must not loop into a third attempt');
  assert.equal(mock.received('attach_session').length, 2);
  assert.equal(rec.count('fatal'), 1);
});

test('resume rejected AND fresh retry rejected (attach-stage error frames) -> original attach-rejected fatal names both failures, exactly two attempts', async (t) => {
  const { mock, conn, rec } = await setup(
    t,
    {
      rejectAttach: {
        code: 'invalid_attach_request',
        message: 'Session request rejected',
        closeCode: 1008,
        closeReason: 'Invalid attach request',
        closeDelayMs: 5,
      },
    },
    { initialBackoffMs: 20, attachRejectGraceMs: 40 },
  );
  const connectP = conn.connect('sess-legacy-other-user');
  await assert.rejects(connectP, (err) => {
    assert.ok(err instanceof MossConnectionError);
    assert.equal(err.info?.kind, 'attach-rejected', 'the original rejection kind is surfaced');
    assert.equal(err.code, 'invalid_attach_request');
    assert.equal(err.info?.closeCode, 1008);
    assert.match(err.message, /resume rejected/);
    assert.match(err.message, /fresh session retry also failed/);
    return true;
  });
  const fatal = await rec.waitFor('fatal');
  assert.equal(fatal.kind, 'attach-rejected');
  assert.match(fatal.message, /resume rejected/);
  assert.match(fatal.message, /fresh session retry also failed/);
  assert.equal(conn.state, 'closed');
  assert.equal(rec.count('fatal'), 1);
  assert.deepEqual(mock.received('attach_session').map((a) => a.frame.session_id), ['sess-legacy-other-user', null]);
  await delay(250);
  assert.equal(mock.state.upgrades.length, 2);
  assert.equal(mock.received('attach_session').length, 2);
  assert.equal(rec.count('fatal'), 1);
});

test('in-call reconnect whose resume is rejected also falls back once to a fresh session; later reconnects target the NEW id', async (t) => {
  const logs = [];
  const { mock, conn, rec } = await setup(
    t,
    { sessionId: 'sess-call-original', pingIntervalMs: 0 },
    { logger: makeCollectingLogger(logs), initialBackoffMs: 20, maxBackoffMs: 80, attachTimeoutMs: 1500 },
  );
  const first = await conn.connect();
  assert.equal(first.sessionId, 'sess-call-original');

  // From now on the server rejects any resume (as for a session that became unavailable).
  mock.setAttachReject({ onlyWithSessionId: true, sendError: false, closeCode: 1008, closeReason: 'Session request rejected', closeDelayMs: 0 });
  mock.dropActive();
  const reconnected = await rec.waitFor('reconnected', { timeout: 4000 });
  assert.equal(reconnected.sameSession, false, 'a fresh fallback session is never reported as the same session');
  assert.notEqual(reconnected.sessionId, 'sess-call-original');
  assert.equal(conn.state, 'attached');
  assert.equal(conn.sessionId, reconnected.sessionId);
  assert.deepEqual(
    mock.received('attach_session').map((a) => a.frame.session_id),
    [null, 'sess-call-original', null],
    'reconnect tried the attached session id, was rejected, then asked for a fresh one',
  );
  assert.equal(rec.count('fatal'), 0);
  assert.deepEqual(
    rec.payloads('error').map((e) => e.code),
    ['connection_lost'],
    'only the recoverable network error of the dropped socket is reported; the recovered rejection adds no error',
  );
  const warn = logs.find(([level, message, meta]) => level === 'warn' && /fresh session/.test(message));
  assert.ok(warn, 'in-call fallback is logged');
  assert.equal(warn[2].reconnecting, true);
  assert.equal(warn[2].fromSessionId, 'sess-call-original');

  // Once attached to the fresh session, an ordinary reconnect resumes the NEW id.
  const mark = rec.events.length;
  mock.setAttachReject(null);
  mock.dropActive();
  const re2 = await rec.waitFor('reconnected', { after: mark, timeout: 4000 });
  assert.equal(re2.sameSession, true, 'the newly assigned session is resumed normally on the next reconnect');
  assert.equal(re2.sessionId, reconnected.sessionId);
  await eventually(() => mock.received('attach_session').length === 4);
  assert.equal(mock.received('attach_session')[3].frame.session_id, reconnected.sessionId);
  assert.equal(rec.count('fatal'), 0);
});
