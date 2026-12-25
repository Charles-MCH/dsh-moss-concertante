/**
 * Remote gateway read-only voice activity SSE (`GET /events`, contract v1).
 *
 * Real node:http + ws servers on ephemeral ports, exercised through real HTTP
 * clients and a fake GatewayHostPort / TokenPort. Also covers the transport
 * class directly with a fake ServerResponse for deterministic queue overflow
 * and backpressure assertions. No manager / MOSS / DSH code is imported.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
// Side-effect only: registers the resolve hook that lets the TypeScript store
// source (which imports sibling `.js` specifiers) load under Node type stripping.
import './helpers/mock-dsh.mjs';

const { RemoteGateway } = await import('../src/gateway/server.ts');
const { GatewayVoiceEventStreams } = await import('../src/gateway/events.ts');
const {
  VOICE_EVENTS_HEARTBEAT_MS,
  VOICE_EVENTS_MAX_QUEUE,
  VOICE_EVENTS_HEARTBEAT_FRAME,
} = await import('../src/voice-activity-sse.ts');

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

const activeGateways = [];
const activeStreams = new Set();
const activeSockets = new Set();

afterEach(async () => {
  for (const stream of [...activeStreams]) {
    try {
      stream.destroy();
    } catch {
      /* ignore */
    }
  }
  activeStreams.clear();
  for (const ws of [...activeSockets]) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
  activeSockets.clear();
  for (const gateway of activeGateways.splice(0)) {
    try {
      await gateway.dispose();
    } catch {
      /* ignore */
    }
  }
});

const TOKEN_A = 'mlg_test_token_alpha_0123456789abcdefghijklmnop';
const TOKEN_B = 'mlg_test_token_beta_0123456789abcdefghijklmnopq';
const TOKEN_PAIRING = 'mlg_pairing_token_0123456789abcdefghijklmnopqrstuvwxyz';

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await delay(5);
  }
}

/**
 * Token store fake. `revokeNotify` mimics the real JsonStore (revocation epoch
 * + onTokenRevoked notice); without it (the default of the original gateway
 * fake) the store is not revocation-aware, so the gateway must fall back to
 * full verification on every re-check tick.
 */
function createTokens(tokens = [TOKEN_A], { revokeNotify = true } = {}) {
  const records = new Map(tokens.map((token, index) => [token, {
    id: `tok-${index}`,
    tokenHash: sha256Hex(token),
    label: `test-${index}`,
    createdAt: 1,
  }]));
  // A pairing token record must never authenticate GET /events (only the device
  // token gate is used; kind:'pairing' is rejected by verifyTokenDetailed).
  records.set(TOKEN_PAIRING, { id: 'tok-pairing', tokenHash: sha256Hex(TOKEN_PAIRING), label: 'pairing', createdAt: 1, kind: 'pairing' });
  const revoked = new Set();
  const silentlyInvalid = new Set();
  const listeners = new Set();
  const port = {
    async verifyToken(token) {
      if (typeof token !== 'string') return undefined;
      if (revoked.has(token) || silentlyInvalid.has(token)) return undefined;
      const record = records.get(token);
      return record ? { ...record } : undefined;
    },
  };
  if (revokeNotify) {
    port.revocationEpoch = 0;
    port.onTokenRevoked = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
  }
  return {
    port,
    records,
    revoked,
    listeners,
    /** Real-store revocation: bump epoch + notify listeners with the token hash. */
    revokeNotify(token) {
      revoked.add(token);
      port.revocationEpoch += 1;
      const hash = sha256Hex(token);
      for (const listener of [...listeners]) listener(hash);
    },
    /** Expiry/removal the gateway only learns from verifyToken (no notice). */
    revokeSilent(token) {
      silentlyInvalid.add(token);
    },
  };
}

/** Fake read-only voice activity source (contract v1 event shape). */
function createVoiceSource() {
  let seq = 0;
  let muted = false;
  const listeners = new Set();
  const snapshot = () => ({
    v: 1,
    seq,
    at: 1,
    type: 'snapshot',
    phase: 'idle',
    prevPhase: null,
    reason: 'snapshot',
    since: 1,
    callState: 'idle',
    callEpoch: 0,
    callId: null,
    recoverable: false,
    standby: false,
    muted,
    listening: false,
    thinking: false,
    speaking: false,
    toolActive: 0,
    pending: { interactions: 0, approvals: 0, questions: 0, credentials: 0 },
    run: null,
    playback: null,
    lastError: null,
    delta: null,
  });
  const emitMute = (next) => {
    muted = next === true;
    seq += 1;
    const event = { ...snapshot(), type: 'delta', seq, reason: 'mute', delta: { event: 'mute', muted } };
    for (const listener of [...listeners]) listener(event);
  };
  return {
    listeners,
    snapshot,
    emitMute,
    get seq() {
      return seq;
    },
    onVoiceActivity(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getVoiceActivitySnapshot: snapshot,
  };
}

/** Fake GatewayHostPort + the optional read-only voice activity hooks. */
function createFakeHost(source) {
  const state = {
    callState: 'idle',
    sentAudio: [],
    audioListeners: new Set(),
    transcriptListeners: new Set(),
    stateListeners: new Set(),
    resolvedListeners: new Set(),
    newInteractionListeners: new Set(),
  };
  const host = {
    getCallState: () => state.callState,
    sendAudioUp: (pcm) => {
      state.sentAudio.push(Buffer.from(pcm));
    },
    onAudioOut: (cb) => {
      state.audioListeners.add(cb);
      return () => state.audioListeners.delete(cb);
    },
    onTranscript: (cb) => {
      state.transcriptListeners.add(cb);
      return () => state.transcriptListeners.delete(cb);
    },
    onStateChange: (cb) => {
      state.stateListeners.add(cb);
      return () => state.stateListeners.delete(cb);
    },
    interrupt: () => {},
    mute: () => {},
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => undefined,
    onInteractionResolved: (cb) => {
      state.resolvedListeners.add(cb);
      return () => state.resolvedListeners.delete(cb);
    },
    onInteractionNew: (cb) => {
      state.newInteractionListeners.add(cb);
      return () => state.newInteractionListeners.delete(cb);
    },
    onVoiceActivity: (cb) => source.onVoiceActivity(cb),
    getVoiceActivitySnapshot: () => source.snapshot(),
  };
  const emitAudioOut = (chunk) => {
    const full = { sampleRate: 24000, chunkId: 'c0', runId: 'r0', turnId: 't0', last: false, ...chunk };
    for (const cb of [...state.audioListeners]) cb(full);
  };
  return { host, state, emitAudioOut };
}

async function makeGateway({ source = createVoiceSource(), tokens = createTokens(), gateway = {} } = {}) {
  const fake = createFakeHost(source);
  const instance = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: tokens.port,
    voiceEventsHeartbeatMs: 60_000,
    ...gateway,
  });
  activeGateways.push(instance);
  await instance.start();
  return { gateway: instance, fake, source, tokens, port: instance.port };
}

/* -------------------------------------------------------------------------- */
/* HTTP / SSE client helpers                                                  */
/* -------------------------------------------------------------------------- */

function rawRequest(port, method, path, { token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (token !== undefined) requestHeaders.Authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: requestHeaders, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** Parse one SSE block (without the trailing blank line). */
function parseSseBlock(block) {
  if (block.startsWith(':')) return { kind: 'comment', text: `${block}\n\n` };
  const lines = block.split('\n');
  let event = null;
  let id = null;
  let data = null;
  for (const line of lines) {
    if (line.startsWith('event: ')) event = line.slice('event: '.length);
    else if (line.startsWith('id: ')) id = Number(line.slice('id: '.length));
    else if (line.startsWith('data: ')) data = JSON.parse(line.slice('data: '.length));
  }
  return { kind: 'event', event, id, data, text: `${block}\n\n` };
}

/** Real HTTP SSE client with frame buffering + wait helpers. */
function openSse(port, { token = TOKEN_A, headers = {}, path = '/events' } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (token !== undefined) requestHeaders.Authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: requestHeaders, agent: false }, (res) => {
      const stream = {
        req,
        res,
        status: res.statusCode,
        headers: res.headers,
        frames: [],
        allFrames: [],
        ended: false,
        closed: false,
        error: null,
      };
      const frameWaiters = [];
      const endWaiters = [];
      let partial = '';
      const finishEndWaiters = () => {
        for (const waiter of endWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
      };
      const deliver = (frame) => {
        stream.allFrames.push(frame);
        for (let i = 0; i < frameWaiters.length; i += 1) {
          if (frameWaiters[i].predicate(frame)) {
            const [waiter] = frameWaiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(frame);
            return;
          }
        }
        stream.frames.push(frame);
      };
      stream.waitForFrame = (predicate, waitMs = 3000) => {
        const index = stream.frames.findIndex(predicate);
        if (index >= 0) return Promise.resolve(stream.frames.splice(index, 1)[0]);
        return new Promise((resolveFrame, rejectFrame) => {
          const waiter = { predicate };
          waiter.timer = setTimeout(() => {
            const at = frameWaiters.indexOf(waiter);
            if (at >= 0) frameWaiters.splice(at, 1);
            rejectFrame(new Error(`timeout waiting for SSE frame; seen=${stream.allFrames.map((f) => (f.kind === 'comment' ? 'comment' : f.data?.type)).join(',')}`));
          }, waitMs);
          waiter.resolve = resolveFrame;
          frameWaiters.push(waiter);
        });
      };
      stream.waitEnd = (waitMs = 3000) => {
        if (stream.ended || stream.closed) return Promise.resolve();
        return new Promise((resolveEnd, rejectEnd) => {
          const waiter = {};
          waiter.timer = setTimeout(() => {
            const at = endWaiters.indexOf(waiter);
            if (at >= 0) endWaiters.splice(at, 1);
            rejectEnd(new Error('timeout waiting for SSE response to end'));
          }, waitMs);
          waiter.resolve = resolveEnd;
          endWaiters.push(waiter);
        });
      };
      stream.destroy = () => {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      };
      activeStreams.add(stream);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        partial += chunk;
        let index;
        while ((index = partial.indexOf('\n\n')) >= 0) {
          const block = partial.slice(0, index);
          partial = partial.slice(index + 2);
          if (block.length > 0) deliver(parseSseBlock(block));
        }
      });
      res.on('end', () => {
        stream.ended = true;
        activeStreams.delete(stream);
        finishEndWaiters();
      });
      res.on('close', () => {
        stream.closed = true;
        activeStreams.delete(stream);
        finishEndWaiters();
      });
      res.on('error', (error) => {
        stream.error = error;
        stream.ended = true;
        activeStreams.delete(stream);
        finishEndWaiters();
      });
      resolve(stream);
    });
    req.on('error', (error) => {
      reject(error);
    });
    req.end();
  });
}

/** Minimal real WS client for the existing /audio endpoint. */
function openWs(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    activeSockets.add(ws);
    const frames = [];
    const waiters = [];
    const closeWaiters = [];
    let closedInfo = null;
    const deliver = (frame) => {
      for (let i = 0; i < waiters.length; i += 1) {
        if (waiters[i].predicate(frame)) {
          const [waiter] = waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
          return;
        }
      }
      frames.push(frame);
    };
    ws.on('message', (data) => {
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        frame = { type: '__nonjson__', raw: data.toString() };
      }
      deliver(frame);
    });
    ws.on('close', (code, reason) => {
      closedInfo = { code, reason: reason.toString() };
      activeSockets.delete(ws);
      for (const waiter of closeWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(closedInfo);
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        send: (frame) => ws.send(JSON.stringify(frame)),
        waitFor(predicate, waitMs = 2500) {
          const index = frames.findIndex(predicate);
          if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
          return new Promise((resolveFrame, rejectFrame) => {
            const waiter = { predicate };
            waiter.timer = setTimeout(() => {
              const at = waiters.indexOf(waiter);
              if (at >= 0) waiters.splice(at, 1);
              rejectFrame(new Error(`timeout waiting for ws frame; buffered=[${frames.map((f) => f.type).join(', ')}]`));
            }, waitMs);
            waiter.resolve = resolveFrame;
            waiters.push(waiter);
          });
        },
        waitClose(waitMs = 2500) {
          if (closedInfo !== null) return Promise.resolve(closedInfo);
          return new Promise((resolveClose, rejectClose) => {
            const waiter = {};
            waiter.timer = setTimeout(() => {
              const at = closeWaiters.indexOf(waiter);
              if (at >= 0) closeWaiters.splice(at, 1);
              rejectClose(new Error('timeout waiting for ws close'));
            }, waitMs);
            waiter.resolve = resolveClose;
            closeWaiters.push(waiter);
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

/* -------------------------------------------------------------------------- */
/* Auth, headers and frame sequence                                           */
/* -------------------------------------------------------------------------- */

test('网关 GET /events 鉴权与帧：无/无效令牌与 pairing 令牌均 401（回环同令牌要求），有效设备令牌首帧 snapshot、后续 delta、id 递增、不重放 Last-Event-ID', async () => {
  const tokens = createTokens([TOKEN_A]);
  const { port, source } = await makeGateway({ tokens });

  const none = await rawRequest(port, 'GET', '/events');
  assert.equal(none.status, 401);
  assert.equal(JSON.parse(none.text).error.code, 'unauthorized');
  const invalid = await rawRequest(port, 'GET', '/events', { token: 'mlg_not_a_real_token' });
  assert.equal(invalid.status, 401);
  // Pairing tokens are for POST /pairing/redeem only; GET /events rejects them.
  const pairing = await rawRequest(port, 'GET', '/events', { token: TOKEN_PAIRING });
  assert.equal(pairing.status, 401);
  // A loopback caller still needs a device token; an audio ticket is NOT an
  // alternative credential here (tickets only apply to the WS /audio upgrade).
  const ticket = await rawRequest(port, 'GET', '/events', { token: 'mlga_loopback_ticket_never_issued' });
  assert.equal(ticket.status, 401);
  // Wrong method: device token is verified first, then 405 + Allow: GET.
  const post = await rawRequest(port, 'POST', '/events', { token: TOKEN_A });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET');
  assert.equal(post.headers.connection, 'close');
  // Unknown endpoints keep their existing 404 behavior.
  const unknown = await rawRequest(port, 'GET', '/nope', { token: TOKEN_A });
  assert.equal(unknown.status, 404);

  assert.equal(source.listeners.size, 0, 'rejected requests never subscribe to the voice stream');

  const stream = await openSse(port);
  assert.equal(stream.status, 200);
  assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(stream.headers['cache-control'], 'no-cache, no-transform');
  assert.equal(stream.headers.connection, 'keep-alive');
  assert.notEqual(stream.headers.connection, 'close');
  assert.equal(stream.headers['content-length'], undefined);
  assert.equal(source.listeners.size, 1);

  const first = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(first.event, 'voice');
  assert.equal(first.id, 0);
  assert.equal(first.id, first.data.seq);
  assert.equal(first.data.v, 1);
  assert.equal(first.data.type, 'snapshot');
  assert.equal(first.data.delta, null);
  assert.equal(first.data.reason, 'snapshot');
  assert.equal(first.data.muted, false);
  assert.ok(first.text.startsWith('event: voice\nid: 0\ndata: '));
  assert.ok(first.text.endsWith('\n\n'));

  source.emitMute(true);
  const second = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(second.event, 'voice');
  assert.equal(second.id, 1);
  assert.ok(second.id > first.id, 'delta id is greater than the snapshot seq');
  assert.equal(second.data.type, 'delta');
  assert.deepEqual(second.data.delta, { event: 'mute', muted: true });
  assert.equal(second.data.muted, true);
  assert.ok(second.text.includes('\nid: 1\ndata: '));

  // A second connection with Last-Event-ID gets a fresh snapshot only: no
  // history is replayed (the snapshot is the resync).
  const replay = await openSse(port, { headers: { 'Last-Event-ID': '999999', accept: 'text/event-stream' } });
  const replayed = await replay.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(replayed.data.type, 'snapshot');
  assert.equal(replayed.id, source.seq);
  assert.equal(replayed.data.seq, source.seq);
  assert.equal(replayed.data.muted, true);
  assert.equal(replay.allFrames.filter((frame) => frame.kind === 'event').length, 1, 'no historical frames were replayed');

  // Both live connections receive the next delta with the same incremented id.
  source.emitMute(false);
  const [a, b] = await Promise.all([
    stream.waitForFrame((frame) => frame.kind === 'event', 2000),
    replay.waitForFrame((frame) => frame.kind === 'event', 2000),
  ]);
  assert.equal(a.id, 2);
  assert.equal(b.id, 2);
  assert.equal(a.data.type, 'delta');
  assert.equal(b.data.type, 'delta');

  // Existing endpoints keep working unchanged alongside /events.
  const state = await rawRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.text).state, 'idle');
  assert.equal(state.headers['content-type'], 'application/json; charset=utf-8');
});

test('网关 GET /events 心跳：每 heartbeatMs 发送 ": ping" 注释帧且不产生额外数据帧', async () => {
  const { port, source } = await makeGateway({ gateway: { voiceEventsHeartbeatMs: 25 } });
  const stream = await openSse(port);
  const first = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(first.data.type, 'snapshot');
  const beat1 = await stream.waitForFrame((frame) => frame.kind === 'comment', 2000);
  assert.equal(beat1.text, ': ping\n\n');
  const beat2 = await stream.waitForFrame((frame) => frame.kind === 'comment', 2000);
  assert.equal(beat2.text, ': ping\n\n');
  assert.equal(stream.allFrames.filter((frame) => frame.kind === 'event').length, 1, 'heartbeats never emit data frames');
  assert.equal(source.seq, 0, 'heartbeats do not advance the event sequence');
  // Data frames still flow between heartbeats.
  source.emitMute(true);
  const delta = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(delta.id, 1);
  assert.deepEqual(delta.data.delta, { event: 'mute', muted: true });
});

/* -------------------------------------------------------------------------- */
/* Token revocation + periodic re-check                                       */
/* -------------------------------------------------------------------------- */

test('网关 GET /events 令牌吊销即时生效：onTokenRevoked 关闭匹配令牌的流并退订，其他令牌的流不受影响，新请求 401', async () => {
  const tokens = createTokens([TOKEN_A, TOKEN_B]);
  const { port, source, gateway } = await makeGateway({ tokens, gateway: { tokenRecheckIntervalMs: 60_000 } });
  const victim = await openSse(port, { token: TOKEN_A });
  const survivor = await openSse(port, { token: TOKEN_B });
  await victim.waitForFrame((frame) => frame.kind === 'event', 2000);
  await survivor.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(source.listeners.size, 2);
  assert.equal(gateway.voiceEvents.size, 2);

  tokens.revokeNotify(TOKEN_A);

  await victim.waitEnd(2000);
  assert.equal(victim.ended || victim.closed, true);
  await waitUntil(() => source.listeners.size === 1 && gateway.voiceEvents.size === 1, 2000, 'revoked stream cleaned up');
  assert.equal(survivor.ended, false, 'a different token keeps its stream');
  assert.equal(survivor.closed, false);

  // The surviving stream is still live and receives deltas.
  source.emitMute(true);
  const delta = await survivor.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.deepEqual(delta.data.delta, { event: 'mute', muted: true });

  // New HTTP requests with the revoked token are 401 (generic gate).
  const denied = await rawRequest(port, 'GET', '/events', { token: TOKEN_A });
  assert.equal(denied.status, 401);
  assert.equal(JSON.parse(denied.text).error.code, 'unauthorized');
  const state = await rawRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 401, 'existing HTTP endpoints still see the revocation');

  // A fresh /audio WS handshake with the revoked token stays 401 too.
  await assert.rejects(
    openWs(`ws://127.0.0.1:${port}/audio`, TOKEN_A),
    () => true,
  );
});

test('网关 GET /events 周期重验：无吊销通知的令牌存储下，tokenRecheckIntervalMs 复查发现失效即关闭该流，其他令牌保持可用', async () => {
  const tokens = createTokens([TOKEN_A, TOKEN_B], { revokeNotify: false });
  const { port, source, gateway } = await makeGateway({ tokens, gateway: { tokenRecheckIntervalMs: 25 } });
  const victim = await openSse(port, { token: TOKEN_A });
  const survivor = await openSse(port, { token: TOKEN_B });
  await victim.waitForFrame((frame) => frame.kind === 'event', 2000);
  await survivor.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(gateway.voiceEvents.size, 2);

  tokens.revokeSilent(TOKEN_A);

  await victim.waitEnd(2000);
  assert.equal(victim.ended || victim.closed, true);
  await waitUntil(() => source.listeners.size === 1 && gateway.voiceEvents.size === 1, 2000, 'periodic recheck closed the invalid stream');
  assert.equal(survivor.ended, false);

  // Several more re-check ticks: the valid token's stream stays open and usable.
  await delay(120);
  assert.equal(survivor.ended, false);
  assert.equal(gateway.voiceEvents.size, 1);
  source.emitMute(false);
  const delta = await survivor.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(delta.data.type, 'delta');
  assert.deepEqual(delta.data.delta, { event: 'mute', muted: false });
});

/* -------------------------------------------------------------------------- */
/* Queue, resync, backpressure (transport class + real HTTP slow consumer)    */
/* -------------------------------------------------------------------------- */

function createFakeResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.headersSent = false;
  res.written = [];
  res.accept = true;
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headersSent = true;
    res.responseHeaders = headers;
  };
  res.write = (chunk) => {
    res.written.push(chunk);
    return res.accept;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  res.destroy = () => {
    res.destroyed = true;
  };
  return res;
}

test('GatewayVoiceEventStreams 有界队列与背压：publisher 仅入队并异步发送（不同步写 socket），溢出丢弃最旧 delta 并在下一次发送前补最新 snapshot，write=false 时等待 drain', async () => {
  const source = createVoiceSource();
  // Contract defaults are reused verbatim from the owner-only transport.
  assert.equal(VOICE_EVENTS_HEARTBEAT_MS, 15_000);
  assert.equal(VOICE_EVENTS_MAX_QUEUE, 64);
  assert.equal(VOICE_EVENTS_HEARTBEAT_FRAME, ': ping\n\n');
  const defaultStreams = new GatewayVoiceEventStreams();
  const defaultConnection = defaultStreams.open(source, createFakeResponse(), { token: TOKEN_A, tokenHash: sha256Hex(TOKEN_A) });
  assert.equal(defaultConnection.heartbeatMs, 15_000);
  assert.equal(defaultConnection.maxQueue, 64);
  defaultStreams.closeAll();
  assert.equal(source.listeners.size, 0);

  const res = createFakeResponse();
  const streams = new GatewayVoiceEventStreams({ heartbeatMs: 60_000, maxQueue: 64 });
  const connection = streams.open(source, res, { token: TOKEN_A, tokenHash: sha256Hex(TOKEN_A) });
  assert.equal(connection.closed, false);
  assert.equal(streams.size, 1);
  assert.equal(source.listeners.size, 1);
  assert.equal(res.status, 200);
  assert.equal(res.responseHeaders['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(res.responseHeaders['cache-control'], 'no-cache, no-transform');
  assert.equal(res.responseHeaders.connection, 'keep-alive');
  assert.equal(res.responseHeaders['content-length'], undefined);
  assert.equal(res.written.length, 1, 'initial snapshot is written immediately');
  const initial = parseSseBlock(res.written[0].slice(0, -2));
  assert.equal(initial.event, 'voice');
  assert.equal(initial.id, 0);
  assert.equal(initial.data.type, 'snapshot');

  // 201 synchronous deltas with no consumer activity: the publisher only
  // appends / schedules, it must not write to the socket inside this burst.
  const before = res.written.length;
  const startedAt = performance.now();
  for (let i = 0; i < 200; i += 1) source.emitMute(i % 2 === 0);
  source.emitMute(true);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 500, `publishing 201 events took ${elapsedMs} ms`);
  assert.equal(res.written.length, before, 'publisher never writes to the socket synchronously');
  assert.equal(connection.pendingDeltas, 64, 'per-connection queue is bounded at maxQueue');
  assert.equal(connection.awaitingSnapshot, true, 'overflow flags a snapshot resync');
  assert.equal(connection.droppedDeltas, 201 - 64, 'oldest pending deltas are dropped');

  // Next flush: one fresh snapshot carrying the latest seq instead of 64 queued deltas.
  await tick();
  assert.equal(res.written.length, before + 1);
  const resync = parseSseBlock(res.written[res.written.length - 1].slice(0, -2));
  assert.equal(resync.data.type, 'snapshot');
  assert.equal(resync.id, source.seq);
  assert.equal(resync.data.seq, source.seq);
  assert.equal(resync.data.muted, true, 'snapshot carries the latest state, not a stale delta');
  assert.equal(resync.data.delta, null);
  assert.equal(connection.pendingDeltas, 0, 'the snapshot superseded the queued stale deltas');
  assert.equal(connection.awaitingSnapshot, false);

  // Backpressure: res.write returns false -> flush pauses until 'drain'.
  res.accept = false;
  source.emitMute(false);
  await tick();
  assert.equal(res.written.length, before + 2, 'exactly one frame is handed to a congested response');
  assert.equal(res.written[res.written.length - 1].includes('"muted":false'), true);
  for (let i = 0; i < 5; i += 1) source.emitMute(i % 2 === 0);
  await tick();
  assert.equal(res.written.length, before + 2, 'nothing is written while waiting for drain');
  assert.equal(connection.pendingDeltas, 5);
  res.accept = true;
  res.emit('drain');
  await tick();
  assert.equal(connection.pendingDeltas, 0);
  assert.equal(res.written.length, before + 7, 'queued deltas resume after drain');
  const tail = res.written.slice(before + 2).map((text) => parseSseBlock(text.slice(0, -2)));
  assert.equal(tail.length, 5);
  for (let i = 1; i < tail.length; i += 1) assert.ok(tail[i].id > tail[i - 1].id, 'resumed deltas keep increasing ids');
  assert.deepEqual(tail[tail.length - 1].data.delta, { event: 'mute', muted: true });

  // close(): unsubscribes, ends the response and releases the token association.
  connection.close();
  assert.equal(connection.closed, true);
  assert.equal(streams.size, 0);
  assert.equal(source.listeners.size, 0);
  assert.equal(res.writableEnded, true);
  assert.equal(connection.pendingDeltas, 0);
  assert.equal(connection.heartbeatTimer, null);
  assert.equal(connection.flushHandle, null);
  source.emitMute(true);
  await tick();
  assert.equal(res.written.length, before + 7, 'closed connection accepts no further frames');
});

test('网关 GET /events 慢消费者：publisher 不为消费者阻塞，队列有界，溢出后下一次发送为最新 snapshot 而不是逐条补发', async () => {
  const { port, source, gateway } = await makeGateway();
  const stream = await openSse(port);
  const first = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(first.data.type, 'snapshot');

  // Stall the client's read side, then publish 241 deltas without awaiting.
  stream.res.socket.pause();
  const startedAt = performance.now();
  for (let i = 0; i < 240; i += 1) source.emitMute(i % 2 === 0);
  source.emitMute(true);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `publishing 241 events with a stalled consumer took ${elapsedMs} ms`);
  assert.equal(source.listeners.size, 1, 'a stalled consumer keeps its single subscription');

  const [connection] = gateway.voiceEvents.list();
  assert.ok(connection.pendingDeltas <= 64, 'queue stays bounded while the consumer is stalled');
  assert.equal(connection.droppedDeltas, 241 - 64);
  assert.equal(connection.awaitingSnapshot, true);

  stream.res.socket.resume();
  const resync = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(resync.data.type, 'snapshot', 'overflow is followed by a fresh snapshot');
  assert.equal(resync.id, source.seq);
  assert.equal(resync.data.seq, source.seq);
  assert.equal(resync.data.muted, true, 'snapshot has the latest state');
  assert.equal(resync.data.delta, null);
  assert.equal(stream.allFrames.filter((frame) => frame.kind === 'event').length, 2, 'the backlog was not delivered delta by delta');
  await waitUntil(() => connection.pendingDeltas === 0, 2000, 'queue drained after resync');

  // Deltas after the snapshot continue normally and are newer than it.
  source.emitMute(false);
  const next = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(next.data.type, 'delta');
  assert.deepEqual(next.data.delta, { event: 'mute', muted: false });
  assert.equal(next.id, source.seq);
  assert.ok(next.id > resync.id);
});

/* -------------------------------------------------------------------------- */
/* Cleanup: client disconnect, dispose, coexistence with /audio               */
/* -------------------------------------------------------------------------- */

test('网关 GET /events 客户端断开：退订语音源、清除心跳定时器与挂起 flush、释放令牌关联；之后的事件不再发送', async () => {
  const { port, source, gateway } = await makeGateway({ gateway: { voiceEventsHeartbeatMs: 20 } });
  const stream = await openSse(port);
  await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  await stream.waitForFrame((frame) => frame.kind === 'comment', 2000);
  assert.equal(source.listeners.size, 1);
  assert.equal(gateway.voiceEvents.size, 1);
  const [connection] = gateway.voiceEvents.list();
  assert.notEqual(connection.heartbeatTimer, null, 'heartbeat timer active while connected');

  // Abrupt client-side disconnect.
  stream.req.destroy();
  stream.res.destroy();
  await waitUntil(() => source.listeners.size === 0 && gateway.voiceEvents.size === 0, 2000, 'SSE cleanup after client disconnect');
  assert.equal(connection.closed, true);
  assert.equal(connection.heartbeatTimer, null, 'heartbeat interval cleared');
  assert.equal(connection.flushHandle, null, 'pending flush cleared');
  assert.equal(connection.pendingDeltas, 0);
  // The token association is released: the gateway no longer tracks this
  // connection, so a revocation notice for its token closes nothing.
  assert.equal(gateway.voiceEvents.closeByTokenHash(sha256Hex(TOKEN_A)), 0);

  // Later events are ignored: no re-subscribe, no write, no queued frames.
  source.emitMute(true);
  await delay(40);
  assert.equal(source.listeners.size, 0);
  assert.equal(connection.pendingDeltas, 0);
  assert.equal(gateway.voiceEvents.size, 0);
});

test('网关 /events 与 /audio 并存：只读流失只发 voice 事件，不接收音频/字幕；/audio 上行下行保持原样；dispose 关闭所有 /events 响应并退订', async () => {
  const { port, source, fake, gateway } = await makeGateway();
  const stream = await openSse(port);
  await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.equal(source.listeners.size, 1);

  // Existing /audio WebSocket keeps its original behavior while an SSE client is connected.
  const client = await openWs(`ws://127.0.0.1:${port}/audio`, TOKEN_A);
  const state = await client.waitFor((frame) => frame.type === 'state');
  assert.equal(state.state, 'idle');
  client.send({ type: 'audio', seq: 1, data: Buffer.alloc(640, 1).toString('base64') });
  await waitUntil(() => fake.state.sentAudio.length === 1, 2000, 'audio frame forwarded to host');
  assert.equal(fake.state.sentAudio[0].length, 640);
  fake.emitAudioOut({ data: Buffer.alloc(320, 2), last: false });
  const audio = await client.waitFor((frame) => frame.type === 'audio');
  assert.equal(audio.type, 'audio');
  assert.equal(audio.chunkId, 'c0');

  // The read-only SSE response carries voice events only — no audio/transcript frames.
  await delay(50);
  assert.equal(stream.allFrames.some((frame) => frame.kind === 'event' && frame.event !== 'voice'), false);
  assert.equal(stream.allFrames.some((frame) => frame.kind === 'event'
    && frame.data !== null
    && (frame.data.type === 'audio' || frame.data.type === 'audioEnd' || frame.data.type === 'transcript')), false);

  source.emitMute(true);
  const delta = await stream.waitForFrame((frame) => frame.kind === 'event', 2000);
  assert.deepEqual(delta.data.delta, { event: 'mute', muted: true });

  // dispose(): every /events response ends (client observes EOF), the tracker
  // subscription is removed, and the existing WS receives its 1001 close.
  const wsClosed = client.waitClose(2000);
  await gateway.dispose();
  await stream.waitEnd(2000);
  assert.equal(stream.ended || stream.closed, true);
  assert.equal(source.listeners.size, 0);
  assert.equal(gateway.voiceEvents.size, 0);
  const closed = await wsClosed;
  assert.equal(closed.code, 1001);
});

test('网关 GET /events 可选宿主钩子缺失：旧宿主仍可启动，/events 返回 501，其他端点不受影响', async () => {
  const host = {
    getCallState: () => 'idle',
    sendAudioUp: () => undefined,
    onAudioOut: () => () => {},
    onTranscript: () => () => {},
    onStateChange: () => () => {},
    interrupt: () => {},
    mute: () => {},
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => undefined,
    onInteractionResolved: () => () => {},
    onInteractionNew: () => () => {},
  };
  const tokens = createTokens([TOKEN_A]);
  const instance = new RemoteGateway({ port: 0, host, tokens: tokens.port });
  activeGateways.push(instance);
  await instance.start();

  const events = await rawRequest(instance.port, 'GET', '/events', { token: TOKEN_A });
  assert.equal(events.status, 501);
  assert.equal(JSON.parse(events.text).error.code, 'voice-events-unavailable');
  const state = await rawRequest(instance.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.text).state, 'idle');
});
