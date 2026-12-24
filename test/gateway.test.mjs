/**
 * Remote gateway tests: real node:http + ws servers on ephemeral ports,
 * exercised through real fetch()/WebSocket clients and a fake GatewayHostPort.
 * No manager / MOSS / DSH code is imported.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
// Side-effect only: registers the resolve hook that lets the TypeScript store
// source (which imports sibling `.js` specifiers) load under Node type stripping.
import './helpers/mock-dsh.mjs';

const { RemoteGateway, GATEWAY_DEFAULTS } = await import('../src/gateway/server.ts');
const { JsonStore } = await import('../src/store.ts');
const { AudioTicketStore } = await import('../src/gateway/audio-tickets.ts');

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

const activeGateways = [];
const activeSockets = new Set();

afterEach(async () => {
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

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function createTokens(tokens = [TOKEN_A]) {
  const records = new Map(tokens.map((token, index) => [token, {
    id: `tok-${index}`,
    tokenHash: `hash-${index}`,
    label: `test-${index}`,
    createdAt: 1,
  }]));
  const revoked = new Set();
  return {
    records,
    revoked,
    revoke(token) {
      revoked.add(token);
    },
    port: {
      async verifyToken(token) {
        if (typeof token !== 'string' || revoked.has(token)) return undefined;
        const record = records.get(token);
        return record ? { ...record } : undefined;
      },
    },
  };
}

function createFakeHost() {
  const state = {
    callState: 'idle',
    sentAudio: [],
    interruptions: 0,
    muteCalls: [],
    callStartCalls: [],
    callStopCalls: [],
    startCallError: null,
    startCallAfterGateError: null,
    startCallGate: null,
    startCallTargetState: 'attached',
    stopCallError: null,
    /** Optional extended status for M-2/M-3 tests; null keeps the historical fake-host shape. */
    hostStatus: null,
    pending: [],
    answers: [],
    answerResult: undefined,
    answerThrow: false,
    emitResolvedOnAnswer: false,
    credentialCalls: [],
    credentialError: null,
    playbackEvents: [],
    audioListeners: new Set(),
    transcriptListeners: new Set(),
    runEndListeners: new Set(),
    stateListeners: new Set(),
    resolvedListeners: new Set(),
    newInteractionListeners: new Set(),
  };
  const host = {
    getCallState: () => state.callState,
    getCallStatus: () => (state.hostStatus === null
      ? undefined
      : {
        state: state.callState,
        callEpoch: state.hostStatus.callEpoch,
        callId: state.hostStatus.callId,
        recoverable: state.hostStatus.recoverable === true,
      }),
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
    onRunAudioEnd: (cb) => {
      state.runEndListeners.add(cb);
      return () => state.runEndListeners.delete(cb);
    },
    onStateChange: (cb) => {
      state.stateListeners.add(cb);
      return () => state.stateListeners.delete(cb);
    },
    interrupt: () => {
      state.interruptions++;
    },
    mute: (muted) => {
      state.muteCalls.push(muted);
    },
    startCall: async (options) => {
      state.callStartCalls.push(options ?? {});
      if (state.startCallError) throw state.startCallError;
      const liveBefore = ['connecting', 'attached', 'paused', 'reconnecting'].includes(state.callState);
      const initiated = !liveBefore;
      if (initiated) {
        state.callState = 'connecting';
        for (const cb of [...state.stateListeners]) cb('connecting');
      }
      if (state.startCallGate) await state.startCallGate;
      if (state.startCallAfterGateError) throw state.startCallAfterGateError;
      if (initiated && state.callState === 'connecting') {
        state.callState = state.startCallTargetState;
        for (const cb of [...state.stateListeners]) cb(state.callState);
      }
      return { state: state.callState };
    },
    stopCall: async (options) => {
      state.callStopCalls.push(options ?? true);
      if (state.stopCallError) throw state.stopCallError;
      const epoch = state.hostStatus === null ? undefined : state.hostStatus.callEpoch;
      if (options !== null && typeof options === 'object' && typeof options.expectedEpoch === 'number' && epoch !== undefined && options.expectedEpoch !== epoch) {
        return { stopped: false, reason: 'epoch-mismatch', currentEpoch: epoch };
      }
      const stopped = ['connecting', 'attached', 'paused', 'reconnecting', 'error', 'offline'].includes(state.callState);
      state.callState = 'idle';
      for (const cb of [...state.stateListeners]) cb('idle');
      return { stopped, state: 'idle' };
    },
    pendingInteractions: () => state.pending.map((req) => req),
    answerInteraction: (requestId, answer) => {
      state.answers.push({ requestId, answer });
      if (state.answerThrow) throw new Error('host answer boom');
      if (state.answerResult !== undefined) return state.answerResult;
      const index = state.pending.findIndex((req) => req.requestId === requestId);
      if (index < 0) return false;
      state.pending.splice(index, 1);
      if (state.emitResolvedOnAnswer) {
        for (const cb of [...state.resolvedListeners]) cb(requestId);
      }
      return true;
    },
    setCredential: async (ref, value, allowBackendModelRead) => {
      state.credentialCalls.push({ ref, value, allowBackendModelRead });
      if (state.credentialError) throw state.credentialError;
      // A return value that must never leak into the HTTP response.
      return { ref, value, secret: 'host-return-must-not-leak' };
    },
    onInteractionResolved: (cb) => {
      state.resolvedListeners.add(cb);
      return () => state.resolvedListeners.delete(cb);
    },
    onInteractionNew: (cb) => {
      state.newInteractionListeners.add(cb);
      return () => state.newInteractionListeners.delete(cb);
    },
    onPlaybackEvent: (event) => {
      state.playbackEvents.push(event);
    },
  };
  const emitAudio = (chunk) => {
    const full = { sampleRate: 24000, chunkId: 'c0', runId: 'r0', turnId: 't0', last: false, ...chunk };
    for (const cb of [...state.audioListeners]) cb(full);
  };
  const emitTranscript = (line) => {
    for (const cb of [...state.transcriptListeners]) cb(line);
  };
  const emitRunAudioEnd = (runId) => {
    for (const cb of [...state.runEndListeners]) cb({ runId });
  };
  const emitState = (next, info) => {
    state.callState = next;
    for (const cb of [...state.stateListeners]) cb(next, info);
  };
  const emitNewInteraction = (req) => {
    state.pending.push(req);
    for (const cb of [...state.newInteractionListeners]) cb(req);
  };
  const emitResolved = (requestId) => {
    for (const cb of [...state.resolvedListeners]) cb(requestId);
  };
  const listenerCount = () => (
    state.audioListeners.size
    + state.transcriptListeners.size
    + state.runEndListeners.size
    + state.stateListeners.size
    + state.resolvedListeners.size
    + state.newInteractionListeners.size
  );
  return { host, state, emitAudio, emitTranscript, emitRunAudioEnd, emitState, emitNewInteraction, emitResolved, listenerCount };
}

async function makeGateway({ fake = createFakeHost(), tokens = createTokens(), gateway = {} } = {}) {
  const instance = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: tokens.port,
    ...gateway,
  });
  activeGateways.push(instance);
  await instance.start();
  return { gateway: instance, fake, tokens, port: instance.port };
}

function makeInteraction(requestId, kind = 'question', extra = {}) {
  return {
    requestId,
    kind,
    sessionId: 'session-1',
    ...(kind === 'approval' ? { toolName: 'bash' } : {}),
    payload: kind === 'approval'
      ? { id: requestId, toolName: 'bash', summary: 'run a command' }
      : { questions: [{ id: 'q1', header: 'Choose', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] },
    createdAt: 1700000000000,
    ...extra,
  };
}

async function httpRequest(port, method, path, options = {}) {
  const { token, headers = {}, body, rawBody, contentType, host = '127.0.0.1' } = options;
  const requestHeaders = { ...headers };
  if (token !== undefined) requestHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (contentType === undefined) requestHeaders['Content-Type'] = 'application/json';
  }
  if (contentType !== undefined && contentType !== null) requestHeaders['Content-Type'] = contentType;
  // undici keeps sockets alive; the gateway answers every non-/state response
  // (success and error alike) with `Connection: close` and ends the socket, so
  // a request issued immediately after such a
  // response can race the client-side pool closing the socket (ECONNRESET
  // before any bytes are exchanged). Retry only that transient transport case.
  let response;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      response = await fetch(`http://${host}:${port}${path}`, { method, headers: requestHeaders, body: payload });
      break;
    } catch (error) {
      lastError = error;
      const code = String(error?.cause?.code ?? error?.code ?? '');
      if (code !== 'ECONNRESET' && code !== 'UND_ERR_SOCKET' && code !== 'EPIPE') throw error;
      await delay(10 + attempt * 20);
    }
  }
  if (response === undefined) throw lastError;
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

/**
 * Send one request with a keep-alive agent and resolve only after the gateway really
 * closed the socket. Used to prove that a response advertises `Connection: close` AND
 * that the server closes the connection (so an OkHttp pool with retries disabled
 * cannot keep a server-closed idle socket for the next single-shot request, e.g. the
 * phone's explicit hang-up). Applies to successful and non-2xx responses alike.
 */
function httpRequestWaitSocketClose(port, method, path, options = {}, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: true });
    let finished = false;
    const headers = { ...(options.headers ?? {}) };
    if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
    let payload;
    if (options.rawBody !== undefined) payload = options.rawBody;
    else if (options.body !== undefined) {
      payload = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      if (options.contentType === undefined) headers['Content-Type'] = 'application/json';
    }
    if (options.contentType !== undefined && options.contentType !== null) headers['Content-Type'] = options.contentType;
    if (payload !== undefined) headers['Content-Length'] = Buffer.byteLength(payload);
    const finish = (settle, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      agent.destroy();
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`gateway kept the ${path} socket open`)), timeoutMs);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      agent,
      headers,
    }, (res) => {
      const socket = res.socket;
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        const settle = () => finish(resolve, { status: res.statusCode, headers: res.headers, text });
        if (socket === null || socket.destroyed || socket.readyState === 'closed') settle();
        else socket.once('close', settle);
      });
    });
    req.on('error', (error) => finish(reject, error));
    req.end(payload);
  });
}

/** POST shorthand (the original helper used by the hang-up control-response tests). */
function httpPostWaitSocketClose(port, path, token, body, timeoutMs = 1500) {
  return httpRequestWaitSocketClose(port, 'POST', path, { token, body }, timeoutMs);
}

/** Connect a real ws client; resolves on open, rejects with {statusCode, body} on a rejected upgrade. */
function connectWs(url, options = {}) {
  const { headers, protocols, timeoutMs = 3000 } = options;
  return new Promise((resolve, reject) => {
    let ws;
    if (protocols !== undefined) ws = new WebSocket(url, protocols, headers ? { headers } : {});
    else if (headers !== undefined) ws = new WebSocket(url, { headers });
    else ws = new WebSocket(url);
    activeSockets.add(ws);

    const buffered = [];
    const all = [];
    const waiters = [];
    const closeWaiters = [];
    let closedInfo = null;
    let settled = false;
    let connectTimer = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (connectTimer !== null) clearTimeout(connectTimer);
      fn(value);
    };

    const client = {
      ws,
      all,
      get closed() {
        return closedInfo;
      },
      send(frame) {
        ws.send(JSON.stringify(frame));
      },
      sendRaw(data, options2) {
        ws.send(data, options2);
      },
      waitFor(predicate, waitMs = 2500) {
        const index = buffered.findIndex(predicate);
        if (index >= 0) {
          const [frame] = buffered.splice(index, 1);
          return Promise.resolve(frame);
        }
        return new Promise((res, rej) => {
          const waiter = { predicate };
          waiter.timer = setTimeout(() => {
            const at = waiters.indexOf(waiter);
            if (at >= 0) waiters.splice(at, 1);
            rej(new Error(`timeout waiting for ws frame; buffered=[${buffered.map((f) => f.type).join(', ')}]`));
          }, waitMs);
          waiter.resolve = (frame) => {
            clearTimeout(waiter.timer);
            res(frame);
          };
          waiters.push(waiter);
        });
      },
      waitClose(waitMs = 3000) {
        if (closedInfo !== null) return Promise.resolve(closedInfo);
        return new Promise((res, rej) => {
          const waiter = {};
          waiter.timer = setTimeout(() => {
            const at = closeWaiters.indexOf(waiter);
            if (at >= 0) closeWaiters.splice(at, 1);
            rej(new Error('timeout waiting for ws close'));
          }, waitMs);
          waiter.resolve = (info) => {
            clearTimeout(waiter.timer);
            res(info);
          };
          closeWaiters.push(waiter);
        });
      },
      close() {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      },
      terminate() {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      },
    };

    ws.on('message', (data) => {
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        frame = { type: '__nonjson__', raw: data.toString() };
      }
      all.push(frame);
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].predicate(frame)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(frame);
          return;
        }
      }
      buffered.push(frame);
    });
    ws.on('close', (code, reason) => {
      closedInfo = { code, reason: reason.toString() };
      activeSockets.delete(ws);
      for (const waiter of closeWaiters.splice(0)) waiter.resolve(closedInfo);
    });
    ws.on('error', (error) => {
      settle(reject, error);
    });
    ws.once('open', () => {
      settle(resolve, client);
    });
    ws.once('unexpected-response', (req, res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        text += chunk;
      });
      res.on('end', () => {
        const error = new Error(`websocket upgrade rejected with ${res.statusCode}`);
        error.statusCode = res.statusCode;
        error.headers = res.headers;
        error.body = text;
        settle(reject, error);
      });
      res.on('error', (error) => settle(reject, error));
    });
    connectTimer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      settle(reject, new Error('websocket connect timeout'));
    }, timeoutMs);
  });
}

function wsUrl(port, host = '127.0.0.1') {
  return `ws://${host}:${port}/audio`;
}

async function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await delay(5);
  }
}

function wsError(predicate = () => true) {
  return (frame) => frame.type === 'error' && predicate(frame);
}

function audioFrame(seq, size = 640, fill = 1) {
  return { type: 'audio', seq, data: Buffer.alloc(size, fill).toString('base64') };
}

/** Expected per-connection `state` frame for a single open connection. */
function stateFrameFor(state, connectionId, muted = false, extra = {}) {
  const {
    globalMuted = false,
    explicitMuted = muted,
    uplink = { selectedConnectionId: null, mode: muted ? 'none' : 'single' },
    ...rest
  } = extra;
  return {
    type: 'state',
    state,
    ...rest,
    globalMuted,
    explicitMuted,
    connectionId,
    muted,
    uplink,
  };
}

async function openAuthed(port, token = TOKEN_A, options = {}) {
  const client = await connectWs(wsUrl(port, options.host), { headers: { Authorization: `Bearer ${token}` } });
  await client.waitFor((frame) => frame.type === 'state');
  return client;
}

/* -------------------------------------------------------------------------- */
/* Authentication + listeners                                                 */
/* -------------------------------------------------------------------------- */

test('HTTP 路由要求 Bearer 令牌：无令牌/错令牌 401，正确令牌 200', async () => {
  const fake = createFakeHost();
  fake.state.callState = 'attached';
  const { port } = await makeGateway({ fake });

  const missing = await httpRequest(port, 'GET', '/state');
  assert.equal(missing.status, 401);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.error.code, 'unauthorized');
  assert.match(missing.headers.get('www-authenticate') ?? '', /^Bearer /);

  const wrong = await httpRequest(port, 'GET', '/state', { token: 'mlg_not_a_real_token' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error.code, 'unauthorized');

  const basic = await httpRequest(port, 'GET', '/state', { headers: { Authorization: 'Basic dXNlcjpwYXNz' } });
  assert.equal(basic.status, 401);

  const bare = await httpRequest(port, 'GET', '/state', { headers: { Authorization: 'Bearer' } });
  assert.equal(bare.status, 401);

  const ok = await httpRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { state: 'attached', globalMuted: false, mutedConnections: {} });
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.match(ok.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(ok.headers.get('access-control-allow-origin'), null);

  // Scheme is case-insensitive.
  const lower = await httpRequest(port, 'GET', '/state', { headers: { Authorization: `bearer ${TOKEN_A}` } });
  assert.equal(lower.status, 200);

  // State changes are read live from the host port.
  fake.state.callState = 'paused';
  const paused = await httpRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.deepEqual(paused.json, { state: 'paused', globalMuted: false, mutedConnections: {} });
});

test('WS 握手同样要求令牌：无令牌/错令牌 HTTP 401，正确令牌打开并收到状态快照', async () => {
  const fake = createFakeHost();
  fake.state.callState = 'connecting';
  const { gateway, port } = await makeGateway({ fake });

  for (const options of [{}, { headers: { Authorization: 'Bearer mlg_wrong' } }, { protocols: ['bearer.mlg_wrong'] }]) {
    await assert.rejects(connectWs(wsUrl(port), options), (error) => {
      assert.equal(error.statusCode, 401);
      assert.equal(JSON.parse(error.body).error.code, 'unauthorized');
      return true;
    });
  }

  const client = await connectWs(wsUrl(port), { headers: { Authorization: `Bearer ${TOKEN_A}` } });
  const snapshot = await client.waitFor((frame) => frame.type === 'state');
  assert.deepEqual(snapshot, stateFrameFor('connecting', 1));
  assert.equal(gateway.getStats().connections, 1);

  client.send({ type: 'ping' });
  assert.deepEqual(await client.waitFor((frame) => frame.type === 'pong'), { type: 'pong' });

  client.close();
  await waitUntil(() => gateway.getStats().connections === 0, 2000, 'connection unregistered');
});

test('回环 127.0.0.1 必听；tailscale 关闭时不绑定额外地址', async () => {
  const { gateway, port } = await makeGateway({ gateway: { tailscaleEnabled: false, tailscaleAddress: '127.0.0.2' } });
  assert.deepEqual(gateway.addresses, [{ address: '127.0.0.1', port, family: 'IPv4' }]);

  const state = await httpRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 200);
  const client = await openAuthed(port);
  client.close();

  // 127.0.0.2 is a valid loopback address on this host, but nothing is bound there.
  await assert.rejects(httpRequest(port, 'GET', '/state', { token: TOKEN_A, host: '127.0.0.2' }));
  await assert.rejects(connectWs(wsUrl(port, '127.0.0.2'), { headers: { Authorization: `Bearer ${TOKEN_A}` } }));
});

test('tailscaleEnabled 时用独立 server 在同端口绑定显式地址（127.0.0.2 模拟）', async () => {
  const { gateway, fake, port } = await makeGateway({
    // Loopback is accepted as a Tailscale bind address only with the explicit
    // test-only escape hatch (default false; production only allows 100.64/10 + fd7a:115c:a1e0::/48).
    gateway: { tailscaleEnabled: true, tailscaleAddress: '127.0.0.2', allowTestAddresses: true },
  });
  assert.equal(gateway.addresses.length, 2);
  assert.deepEqual(gateway.addresses.map((entry) => [entry.address, entry.port]), [
    ['127.0.0.1', port],
    ['127.0.0.2', port],
  ]);
  assert.equal(gateway.getStats().listeners, 2);

  const viaLoopback = await httpRequest(port, 'GET', '/state', { token: TOKEN_A, host: '127.0.0.1' });
  const viaTailscale = await httpRequest(port, 'GET', '/state', { token: TOKEN_A, host: '127.0.0.2' });
  assert.equal(viaLoopback.status, 200);
  assert.equal(viaTailscale.status, 200);
  assert.deepEqual(viaTailscale.json, { state: 'idle', globalMuted: false, mutedConnections: {} });

  // Auth is enforced on the second listener too.
  const unauthorized = await httpRequest(port, 'GET', '/state', { host: '127.0.0.2' });
  assert.equal(unauthorized.status, 401);

  // Both interfaces reach the same gateway instance / host port.
  const client = await openAuthed(port, TOKEN_A, { host: '127.0.0.2' });
  client.send({ type: 'mute', muted: true });
  const mutedFrame = await client.waitFor((frame) => frame.type === 'state' && frame.muted === true);
  assert.deepEqual(mutedFrame, stateFrameFor('idle', 1, true));
  assert.equal(fake.state.muteCalls.length, 0, 'WS mute is per-connection and never reaches host.mute');
  client.close();
});

test('Tailscale 地址拒绝通配符、主机名与缺失配置', () => {
  const fake = createFakeHost();
  const tokens = createTokens();
  for (const tailscaleAddress of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', 'localhost', '100.64.0.1:80', '']) {
    assert.throws(
      () => new RemoteGateway({ port: 0, host: fake.host, tokens: tokens.port, tailscaleEnabled: true, tailscaleAddress }),
      (error) => error instanceof TypeError || error instanceof RangeError,
      `expected rejection for ${JSON.stringify(tailscaleAddress)}`,
    );
  }
  assert.throws(
    () => new RemoteGateway({ port: 0, host: fake.host, tokens: tokens.port, tailscaleEnabled: true }),
    TypeError,
  );
  // Invalid tuning also fails loudly.
  assert.throws(() => new RemoteGateway({ port: 70000, host: fake.host, tokens: tokens.port }), RangeError);
  assert.throws(() => new RemoteGateway({ port: 1.5, host: fake.host, tokens: tokens.port }), RangeError);
  assert.throws(() => new RemoteGateway({ port: 0, host: fake.host, tokens: tokens.port, maxQueuedAudioChunks: 0 }), RangeError);
  assert.throws(() => new RemoteGateway({ port: 0, host: fake.host, tokens: tokens.port, sourceAllowlist: [''] }), TypeError);
});

test('源地址白名单：不匹配的 remoteAddress 被 403 拒绝（HTTP 与 WS），匹配时放行', async () => {
  const denied = await makeGateway({ gateway: { sourceAllowlist: ['100.64.0.9'] } });
  const httpDenied = await httpRequest(denied.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(httpDenied.status, 403);
  assert.equal(httpDenied.json.error.code, 'forbidden-source');
  await assert.rejects(
    connectWs(wsUrl(denied.port), { headers: { Authorization: `Bearer ${TOKEN_A}` } }),
    (error) => {
      assert.equal(error.statusCode, 403);
      assert.equal(JSON.parse(error.body).error.code, 'forbidden-source');
      return true;
    },
  );

  // 127.0.0.1 matches directly.
  const allowed = await makeGateway({ gateway: { sourceAllowlist: ['127.0.0.1'] } });
  const ok = await httpRequest(allowed.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(ok.status, 200);
  const client = await openAuthed(allowed.port);
  client.close();

  // IPv4-mapped IPv6 allowlist entries normalize to the same address.
  const mapped = await makeGateway({ gateway: { sourceAllowlist: ['::ffff:127.0.0.1'] } });
  const okMapped = await httpRequest(mapped.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(okMapped.status, 200);
  const mappedClient = await openAuthed(mapped.port);
  mappedClient.close();
});

/* -------------------------------------------------------------------------- */
/* WebSocket handshake + protocol                                             */
/* -------------------------------------------------------------------------- */

test('WS 支持 Sec-WebSocket-Protocol: bearer.<token> 作为浏览器 fallback；Authorization 优先', async () => {
  const { port } = await makeGateway();

  const viaProtocol = await connectWs(wsUrl(port), { protocols: ['moss-concertante.v1', `bearer.${TOKEN_A}`] });
  assert.equal(viaProtocol.ws.protocol, 'moss-concertante.v1');
  await viaProtocol.waitFor((frame) => frame.type === 'state');
  viaProtocol.send({ type: 'ping', t: 42 });
  assert.deepEqual(await viaProtocol.waitFor((frame) => frame.type === 'pong'), { type: 'pong', t: 42 });
  viaProtocol.close();

  // A bare token entry is accepted as a subprotocol too.
  const bare = await connectWs(wsUrl(port), { protocols: [TOKEN_A] });
  assert.equal(bare.ws.protocol, TOKEN_A);
  await bare.waitFor((frame) => frame.type === 'state');
  bare.close();

  // A malformed Authorization header wins over a valid subprotocol (no fallback).
  await assert.rejects(
    connectWs(wsUrl(port), { headers: { Authorization: 'Bearer wrong' }, protocols: ['moss-concertante.v1', `bearer.${TOKEN_A}`] }),
    (error) => error.statusCode === 401,
  );
  // Query-string tokens are never accepted.
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${port}/audio?token=${TOKEN_A}`),
    (error) => error.statusCode === 401,
  );
  // Unknown upgrade paths are rejected even with a valid token.
  await assert.rejects(
    connectWs(`ws://127.0.0.1:${port}/other`, { headers: { Authorization: `Bearer ${TOKEN_A}` } }),
    (error) => error.statusCode === 404,
  );
});

test('上行音频：canonical base64 解码后按序转发 host；严格递增 seq，乱序/重复丢弃并回 audio-seq', async () => {
  const { fake, port } = await makeGateway();
  const client = await openAuthed(port);

  const pcm0 = Buffer.alloc(640, 0x11);
  const pcm2 = Buffer.alloc(320, 0x22);
  const pcm3 = Buffer.alloc(2, 0x33);
  client.send({ type: 'audio', seq: 0, data: pcm0.toString('base64') });
  client.send({ type: 'audio', seq: 2, data: pcm2.toString('base64') });

  // seq 1 arrives late: it is out of order (regression) and must be dropped with an error.
  client.send({ type: 'audio', seq: 1, data: Buffer.alloc(640, 0x44).toString('base64') });
  const late = await client.waitFor(wsError((frame) => frame.code === 'audio-seq'));
  assert.match(late.message, /seq/);

  // Duplicate of an accepted seq is rejected too.
  client.send({ type: 'audio', seq: 2, data: pcm2.toString('base64') });
  await client.waitFor(wsError((frame) => frame.code === 'audio-seq'));

  client.send({ type: 'audio', seq: 3, data: pcm3.toString('base64') });
  // Gaps are allowed (strictly increasing, not necessarily contiguous): 10 is accepted.
  const pcm10 = Buffer.from([1, 2, 3, 4]);
  client.send({ type: 'audio', seq: 10, data: pcm10.toString('base64') });
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'four audio frames forwarded');

  assert.deepEqual(fake.state.sentAudio.map((buf) => buf.length), [640, 320, 2, 4]);
  assert.ok(fake.state.sentAudio[0].equals(pcm0));
  assert.ok(fake.state.sentAudio[1].equals(pcm2));
  assert.ok(fake.state.sentAudio[2].equals(pcm3));
  assert.ok(fake.state.sentAudio[3].equals(pcm10));

  // Still strictly increasing after the gap: 9 is rejected and never reaches the host.
  client.send({ type: 'audio', seq: 9, data: pcm0.toString('base64') });
  await client.waitFor(wsError((frame) => frame.code === 'audio-seq'));
  await delay(30);
  assert.equal(fake.state.sentAudio.length, 4);

  // Connection is still usable after errors.
  client.send({ type: 'ping' });
  await client.waitFor((frame) => frame.type === 'pong');
});

test('上行音频格式校验：坏 base64/奇数长度/超 1024B/空帧被丢弃且不推进 seq', async () => {
  const { fake, port } = await makeGateway();
  const client = await openAuthed(port);

  const invalidPayloads = [
    'not base64 at all!',
    Buffer.from('abc').toString('base64'), // 3 bytes: odd -> not PCM16
    Buffer.alloc(1026, 5).toString('base64'), // > 1024 bytes
    '',
    `${Buffer.alloc(4, 1).toString('base64').slice(0, 4)} `, // trailing whitespace -> not canonical
  ];
  for (const data of invalidPayloads) {
    client.send({ type: 'audio', seq: 0, data });
    const error = await client.waitFor(wsError((frame) => frame.code === 'audio-invalid'));
    assert.match(error.message, /audio|PCM16|base64|1024/i);
  }

  // Non-integer / negative seq is a schema error, not an ordering error.
  for (const seq of [-1, 1.5, '1', null]) {
    client.send({ type: 'audio', seq, data: Buffer.alloc(4, 1).toString('base64') });
    await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  }
  await delay(30);
  assert.equal(fake.state.sentAudio.length, 0);

  // None of the rejected frames advanced seq: 5 is still the first accepted seq.
  const pcm = Buffer.from([0x10, 0x20, 0x30, 0x40]);
  client.send({ type: 'audio', seq: 5, data: pcm.toString('base64') });
  // A malformed payload at seq 6 does not advance the high-water mark either.
  client.send({ type: 'audio', seq: 6, data: Buffer.alloc(3, 1).toString('base64') });
  await client.waitFor(wsError((frame) => frame.code === 'audio-invalid'));
  client.send({ type: 'audio', seq: 6, data: pcm.toString('base64') });
  await waitUntil(() => fake.state.sentAudio.length === 2, 2000, 'two valid audio frames');
  assert.ok(fake.state.sentAudio[0].equals(pcm));
  assert.ok(fake.state.sentAudio[1].equals(pcm));
});

test('入站控制帧：played / playedRun 转发 host，interrupt 带 playedMs，mute 与 ping', async () => {
  const { fake, port } = await makeGateway();
  const client = await openAuthed(port);

  // ping / pong (with and without echo timestamp).
  client.send({ type: 'ping' });
  assert.deepEqual(await client.waitFor((frame) => frame.type === 'pong'), { type: 'pong' });
  client.send({ type: 'ping', t: 1234.5 });
  assert.deepEqual(await client.waitFor((frame) => frame.type === 'pong'), { type: 'pong', t: 1234.5 });

  // played / playedRun receipts are forwarded verbatim as PlaybackEvent.
  client.send({ type: 'played', runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-1' });
  client.send({ type: 'playedRun', runId: 'run-1', turnId: 'turn-1' });
  await waitUntil(() => fake.state.playbackEvents.length === 2, 2000, 'two playback events');
  assert.deepEqual(fake.state.playbackEvents[0], { kind: 'played', runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-1' });
  assert.deepEqual(fake.state.playbackEvents[1], { kind: 'playedRun', runId: 'run-1', turnId: 'turn-1' });

  // interrupt reports how many ms were really played, then calls host.interrupt().
  client.send({ type: 'interrupt', playedMs: 1234, runId: 'run-1', turnId: 'turn-1' });
  await waitUntil(() => fake.state.interruptions === 1, 2000, 'host interrupt called');
  const interrupted = fake.state.playbackEvents[2];
  assert.deepEqual(interrupted, { kind: 'interrupted', playedMs: 1234, runId: 'run-1', turnId: 'turn-1' });
  // playedMs is optional and defaults to 0.
  client.send({ type: 'interrupt' });
  await waitUntil(() => fake.state.interruptions === 2, 2000, 'second interrupt');
  assert.deepEqual(fake.state.playbackEvents[3], { kind: 'interrupted', playedMs: 0 });

  // mute toggles are PER-CONNECTION: the sender gets a targeted state frame
  // carrying its own new mute value; host.mute is never called.
  const ownConnectionId = client.all.find((frame) => frame.type === 'state').connectionId;
  client.send({ type: 'mute', muted: true });
  const muteOn = await client.waitFor((frame) => frame.type === 'state' && frame.muted === true);
  assert.equal(muteOn.connectionId, ownConnectionId);
  assert.equal(muteOn.explicitMuted, true);
  assert.equal(muteOn.globalMuted, false);
  assert.equal(Object.hasOwn(muteOn, 'mutedConnections'), false, 'WS state carries no full connection mute map');
  client.send({ type: 'mute', muted: false });
  const muteOff = await client.waitFor((frame) => frame.type === 'state' && frame.muted === false && frame.connectionId === ownConnectionId);
  assert.equal(muteOff.connectionId, ownConnectionId);
  assert.equal(fake.state.muteCalls.length, 0, 'WS mute never calls the host-wide mute port');

  // Bad receipts/controls produce errors and do not reach the host.
  const eventsBefore = fake.state.playbackEvents.length;
  const interruptsBefore = fake.state.interruptions;
  client.send({ type: 'played', runId: 'run-1', turnId: 'turn-1' }); // missing chunkId
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'playedRun', runId: '' });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'playedRun', runId: 'run-1', turnId: 7 });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'interrupt', playedMs: -1 });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'interrupt', playedMs: '100' });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'mute', muted: 'yes' });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  client.send({ type: 'ping', t: 'later' });
  await client.waitFor(wsError((frame) => frame.code === 'bad-frame'));
  await delay(30);
  assert.equal(fake.state.playbackEvents.length, eventsBefore);
  assert.equal(fake.state.interruptions, interruptsBefore);
  assert.equal(fake.state.muteCalls.length, 0);
});

test('下行音频：base64/字段正确，last 帧后紧跟 audioEnd；广播到所有已认证客户端', async () => {
  const { fake, port } = await makeGateway();
  const first = await openAuthed(port);
  const second = await openAuthed(port);

  const pcm1 = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]);
  fake.emitAudio({ data: pcm1, sampleRate: 16000, chunkId: 'c1', runId: 'run-7', turnId: 'turn-7', last: false });

  for (const client of [first, second]) {
    const frame = await client.waitFor((item) => item.type === 'audio');
    assert.deepEqual(frame, {
      type: 'audio',
      data: pcm1.toString('base64'),
      sampleRate: 16000,
      chunkId: 'c1',
      runId: 'run-7',
      turnId: 'turn-7',
      last: false,
    });
    assert.ok(Buffer.from(frame.data, 'base64').equals(pcm1));
  }
  // No audioEnd after a non-last chunk.
  await delay(40);
  assert.equal(first.all.some((frame) => frame.type === 'audioEnd'), false);

  const pcm2 = Buffer.from([9, 8, 7, 6, 5, 4]);
  fake.emitAudio({ data: pcm2, sampleRate: 48000, chunkId: 'c2', runId: 'run-7', turnId: 'turn-7', last: true });

  for (const client of [first, second]) {
    const lastFrame = await client.waitFor((item) => item.type === 'audio' && item.chunkId === 'c2');
    const endFrame = await client.waitFor((item) => item.type === 'audioEnd');
    assert.equal(lastFrame.last, true);
    assert.equal(lastFrame.data, pcm2.toString('base64'));
    assert.equal(lastFrame.sampleRate, 48000);
    assert.deepEqual(endFrame, { type: 'audioEnd', runId: 'run-7' });
    const lastIndex = client.all.indexOf(lastFrame);
    const endIndex = client.all.indexOf(endFrame);
    assert.ok(endIndex > lastIndex, 'audioEnd must arrive after its last chunk');
    assert.deepEqual(client.all.slice(lastIndex + 1, endIndex), [], 'audioEnd must immediately follow the last chunk');
  }

  // Transcript / state / interaction pushes are broadcast too.
  fake.emitTranscript({ role: 'assistant', text: '你好', at: 1700000000123 });
  fake.emitState('attached');
  const req = makeInteraction('req-push');
  fake.emitNewInteraction(req);
  for (const client of [first, second]) {
    assert.deepEqual(await client.waitFor((item) => item.type === 'transcript'), {
      type: 'transcript', role: 'assistant', text: '你好', at: 1700000000123,
    });
    assert.deepEqual(await client.waitFor((item) => item.type === 'interaction'), { type: 'interaction', req });
    const state = await client.waitFor((item) => item.type === 'state' && item.state === 'attached');
    assert.equal(state.state, 'attached');
  }
  first.close();
  second.close();
});

test('WS 重连快照：同 token 重连恢复 state、pending interactions 与最近转写（字幕补发），不重放旧音频/audioEnd/error', async () => {
  const { fake, port } = await makeGateway();
  const first = await openAuthed(port);
  assert.equal(fake.listenerCount(), 6);

  fake.emitState('attached');
  await first.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');
  fake.emitTranscript({ role: 'user', text: '旧转写', at: 1 });
  await first.waitFor((frame) => frame.type === 'transcript');
  fake.emitAudio({ data: Buffer.from([1, 2, 3, 4]), sampleRate: 24000, chunkId: 'old-1', runId: 'old-run', turnId: 'old-turn', last: false });
  fake.emitAudio({ data: Buffer.from([5, 6, 7, 8]), sampleRate: 24000, chunkId: 'old-2', runId: 'old-run', turnId: 'old-turn', last: true });
  await first.waitFor((frame) => frame.type === 'audioEnd');
  fake.emitNewInteraction(makeInteraction('req-a'));
  await first.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'req-a');
  // req-b is already pending on the host without a fresh push notification.
  fake.state.pending.push(makeInteraction('req-b', 'approval'));

  first.close();
  await first.waitClose();

  const second = await openAuthed(port);
  const snapshotState = second.all.find((frame) => frame.type === 'state');
  assert.deepEqual(snapshotState, stateFrameFor('attached', 2));
  const pendingFrames = [];
  for (const id of ['req-a', 'req-b']) {
    const frame = await second.waitFor((item) => item.type === 'interaction' && item.req.requestId === id);
    pendingFrames.push(frame.req.requestId);
  }
  assert.deepEqual(pendingFrames.sort(), ['req-a', 'req-b']);
  await delay(120);
  // The reconnect snapshot restores captions too: the finalized line is replayed as an ordinary
  // `transcript` frame (same shape and timestamp as the live push, so a client that kept the
  // line in memory can dedupe it). Old audio, audioEnd and error frames are still never replayed.
  assert.deepEqual(
    second.all.filter((frame) => frame.type === 'transcript'),
    [{ type: 'transcript', role: 'user', text: '旧转写', at: 1 }],
  );
  assert.ok(
    second.all.every((frame) => frame.type === 'state' || frame.type === 'interaction' || frame.type === 'transcript'),
    `unexpected frames: ${second.all.map((f) => f.type).join(',')}`,
  );
  assert.equal(second.all[0].type, 'state', 'the first frame is still the state snapshot');
  assert.equal(second.all[1].type, 'transcript', 'recent captions follow the state frame');
  assert.equal(second.all.filter((frame) => frame.type === 'state').length, 1);
  assert.equal(second.all.filter((frame) => frame.type === 'interaction').length, 2);
  assert.equal(second.all.filter((frame) => frame.type === 'transcript').length, 1);
  assert.equal(second.all.filter((frame) => frame.type === 'audio' || frame.type === 'audioEnd' || frame.type === 'error').length, 0);

  // New audio after reconnect flows to the new connection only.
  fake.emitAudio({ data: Buffer.from([9, 9, 9, 9]), sampleRate: 24000, chunkId: 'new-1', runId: 'new-run', turnId: 'new-turn', last: false });
  const fresh = await second.waitFor((frame) => frame.type === 'audio');
  assert.equal(fresh.chunkId, 'new-1');
  assert.equal(fresh.turnId, 'new-turn');
  assert.equal(first.closed !== null, true);
});

test('入站帧错误处理：坏 JSON/非对象/未知类型/二进制帧回 error，连接保持可用', async () => {
  const { port } = await makeGateway();
  const client = await openAuthed(port);

  client.sendRaw('this is not json');
  assert.equal((await client.waitFor(wsError())).code, 'bad-json');

  for (const raw of ['[]', '"a string"', '42', 'null', '{}', '{"type":123}', '{"type":"nope"}']) {
    client.sendRaw(raw);
    const error = await client.waitFor(wsError());
    assert.equal(error.code, 'bad-frame');
  }

  client.sendRaw(Buffer.from([1, 2, 3, 4]), { binary: true });
  assert.equal((await client.waitFor(wsError())).code, 'bad-frame');

  client.send({ type: 'ping', t: 7 });
  assert.deepEqual(await client.waitFor((frame) => frame.type === 'pong'), { type: 'pong', t: 7 });
});

/* -------------------------------------------------------------------------- */
/* Interactions over HTTP + WS                                                */
/* -------------------------------------------------------------------------- */

test('交互：WS 推送新请求、GET /interactions 列 pending、question/approval 应答与 409 迟到应答', async () => {
  const { fake, port } = await makeGateway();
  const phone = await openAuthed(port);
  const desktop = await openAuthed(port);

  const question = makeInteraction('req:1');
  fake.emitNewInteraction(question);
  for (const client of [phone, desktop]) {
    assert.deepEqual(await client.waitFor((frame) => frame.type === 'interaction'), { type: 'interaction', req: question });
  }
  const listed = await httpRequest(port, 'GET', '/interactions', { token: TOKEN_A });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { interactions: [question] });

  // requestId in the path is URL-decoded ('req%3A1' -> 'req:1').
  const answerBody = { kind: 'question', answers: [{ id: 'q1', selected: ['A'], custom: '补充说明' }] };
  const answered = await httpRequest(port, 'POST', '/interactions/req%3A1/answer', { token: TOKEN_A, body: answerBody });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.json, { ok: true, requestId: 'req:1', accepted: true });
  assert.deepEqual(fake.state.answers[0], {
    requestId: 'req:1',
    answer: { kind: 'question', answers: [{ id: 'q1', selected: ['A'], custom: '补充说明' }] },
  });
  assert.deepEqual(fake.state.pending, []);

  // Both WS clients are told exactly once that the interaction is resolved.
  for (const client of [phone, desktop]) {
    const resolved = await client.waitFor((frame) => frame.type === 'interactionResolved');
    assert.deepEqual(resolved, { type: 'interactionResolved', requestId: 'req:1' });
  }
  await delay(50);
  for (const client of [phone, desktop]) {
    assert.equal(client.all.filter((frame) => frame.type === 'interactionResolved' && frame.requestId === 'req:1').length, 1);
  }

  // Late / duplicate answer is rejected with 409 and never reaches the host again.
  const countBefore = fake.state.answers.length;
  const late = await httpRequest(port, 'POST', '/interactions/req%3A1/answer', { token: TOKEN_A, body: answerBody });
  assert.equal(late.status, 409);
  assert.equal(late.json.ok, false);
  assert.equal(late.json.error.code, 'interaction-not-pending');
  assert.equal(fake.state.answers.length, countBefore + 1); // host called once more, returned false

  // Approval: only allowed-once / rejected are accepted from a remote.
  const approval = makeInteraction('approval-1', 'approval');
  fake.emitNewInteraction(approval);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'approval-1');
  const allowed = await httpRequest(port, 'POST', '/interactions/approval-1/answer', {
    token: TOKEN_A,
    body: { kind: 'approval', outcome: 'allowed-once' },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(fake.state.answers.at(-1), { requestId: 'approval-1', answer: { kind: 'approval', outcome: 'allowed-once' } });
  await desktop.waitFor((frame) => frame.type === 'interactionResolved' && frame.requestId === 'approval-1');

  // Invalid answers are rejected by the gateway before touching the host.
  const approval2 = makeInteraction('approval-2', 'approval');
  fake.emitNewInteraction(approval2);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'approval-2');
  const hostCallsBefore = fake.state.answers.length;
  for (const body of [
    { kind: 'approval', outcome: 'cancelled' },
    { kind: 'approval', outcome: 'unavailable' },
    { kind: 'approval' },
    { kind: 'question', answers: 'nope' },
    { kind: 'question', answers: [{ id: 'q1', selected: [1, 2] }] },
    { kind: 'question', answers: [{ id: '', selected: [] }] },
    { kind: 'question', answers: [{ id: 'q1', selected: [], custom: 5 }] },
    { kind: 'something-else' },
    {},
  ]) {
    const bad = await httpRequest(port, 'POST', '/interactions/approval-2/answer', { token: TOKEN_A, body });
    assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(bad.json.error.code, 'invalid-answer');
  }
  const arrayBody = await httpRequest(port, 'POST', '/interactions/approval-2/answer', { token: TOKEN_A, rawBody: '[]', contentType: 'application/json' });
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error.code, 'invalid-answer');
  const malformed = await httpRequest(port, 'POST', '/interactions/approval-2/answer', { token: TOKEN_A, rawBody: '{oops', contentType: 'application/json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'invalid-json');
  const wrongType = await httpRequest(port, 'POST', '/interactions/approval-2/answer', { token: TOKEN_A, rawBody: '{}', contentType: 'text/plain' });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error.code, 'unsupported-media-type');
  const wrongMethod = await httpRequest(port, 'GET', '/interactions/approval-2/answer', { token: TOKEN_A });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal(fake.state.answers.length, hostCallsBefore);

  // `kind` may be omitted and is then inferred from answers[] / outcome.
  const approval3 = makeInteraction('approval-3', 'approval');
  fake.emitNewInteraction(approval3);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'approval-3');
  const inferredApproval = await httpRequest(port, 'POST', '/interactions/approval-3/answer', {
    token: TOKEN_A,
    body: { outcome: 'rejected' },
  });
  assert.equal(inferredApproval.status, 200);
  assert.deepEqual(fake.state.answers.at(-1), { requestId: 'approval-3', answer: { kind: 'approval', outcome: 'rejected' } });
  const question2 = makeInteraction('question-2');
  fake.emitNewInteraction(question2);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'question-2');
  const inferredQuestion = await httpRequest(port, 'POST', '/interactions/question-2/answer', {
    token: TOKEN_A,
    body: { answers: [{ id: 'q1', selected: ['B'] }] },
  });
  assert.equal(inferredQuestion.status, 200);
  assert.deepEqual(fake.state.answers.at(-1), { requestId: 'question-2', answer: { kind: 'question', answers: [{ id: 'q1', selected: ['B'] }] } });

  // A host exception maps to 500 and leaves the interaction pending.
  fake.state.answerThrow = true;
  const boom = await httpRequest(port, 'POST', '/interactions/approval-2/answer', { token: TOKEN_A, body: { kind: 'approval', outcome: 'rejected' } });
  assert.equal(boom.status, 500);
  assert.equal(boom.json.error.code, 'internal');
  fake.state.answerThrow = false;
  assert.equal(fake.state.pending.some((req) => req.requestId === 'approval-2'), true);
});

test('interactionResolved 广播去重：host 回调与 HTTP 应答路径都只通知一次；PC 先答也通知手机', async () => {
  const { fake, port } = await makeGateway();
  const phone = await openAuthed(port);
  const other = await openAuthed(port);

  // Host emits resolved synchronously from inside answerInteraction; the gateway's
  // own broadcast after acceptance must not produce a second frame.
  fake.state.emitResolvedOnAnswer = true;
  const req1 = makeInteraction('req-sync');
  fake.emitNewInteraction(req1);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'req-sync');
  const answer = await httpRequest(port, 'POST', '/interactions/req-sync/answer', {
    token: TOKEN_A,
    body: { kind: 'question', answers: [{ id: 'q1', selected: ['A'] }] },
  });
  assert.equal(answer.status, 200);
  for (const client of [phone, other]) {
    await client.waitFor((frame) => frame.type === 'interactionResolved' && frame.requestId === 'req-sync');
  }
  await delay(60);
  for (const client of [phone, other]) {
    assert.equal(client.all.filter((frame) => frame.type === 'interactionResolved' && frame.requestId === 'req-sync').length, 1);
  }

  // PC answers first: host announcement is broadcast once even if the host repeats it.
  const req2 = makeInteraction('req-pc');
  fake.emitNewInteraction(req2);
  await phone.waitFor((frame) => frame.type === 'interaction' && frame.req.requestId === 'req-pc');
  fake.state.pending = fake.state.pending.filter((req) => req.requestId !== 'req-pc');
  fake.emitResolved('req-pc');
  fake.emitResolved('req-pc');
  for (const client of [phone, other]) {
    const frame = await client.waitFor((item) => item.type === 'interactionResolved' && item.requestId === 'req-pc');
    assert.deepEqual(frame, { type: 'interactionResolved', requestId: 'req-pc' });
  }
  await delay(40);
  for (const client of [phone, other]) {
    assert.equal(client.all.filter((frame) => frame.type === 'interactionResolved' && frame.requestId === 'req-pc').length, 1);
  }
  // A late phone answer for the PC-resolved request is refused with 409 and broadcasts nothing new.
  const late = await httpRequest(port, 'POST', '/interactions/req-pc/answer', {
    token: TOKEN_A,
    body: { kind: 'question', answers: [{ id: 'q1', selected: ['B'] }] },
  });
  assert.equal(late.status, 409);
  await delay(40);
  assert.equal(phone.all.filter((frame) => frame.type === 'interactionResolved' && frame.requestId === 'req-pc').length, 1);

  // Host notification for a request the gateway never answered is still broadcast.
  fake.emitResolved('req-from-pc-only');
  assert.deepEqual(await other.waitFor((frame) => frame.type === 'interactionResolved'), { type: 'interactionResolved', requestId: 'req-from-pc-only' });
});

/* -------------------------------------------------------------------------- */
/* Credentials                                                                */
/* -------------------------------------------------------------------------- */

test('POST /credentials：成功响应不回显 value、不转发 WS，host 收到 ref/value/allowBackendModelRead', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const framesAfterSnapshot = client.all.length;
  const secret = 's3cr3t-Value-!@#-must-not-leak';

  const withFlag = await httpRequest(port, 'POST', '/credentials', {
    token: TOKEN_A,
    body: { ref: 'MY_SECRET', value: secret, allowBackendModelRead: true },
  });
  assert.equal(withFlag.status, 200);
  assert.deepEqual(withFlag.json, { ok: true, ref: 'MY_SECRET', configured: true });
  assert.equal(Object.hasOwn(withFlag.json, 'value'), false);
  assert.equal(withFlag.text.includes(secret), false);
  assert.equal(withFlag.text.includes('host-return-must-not-leak'), false);
  assert.equal(withFlag.headers.get('cache-control'), 'no-store');
  assert.deepEqual(fake.state.credentialCalls[0], { ref: 'MY_SECRET', value: secret, allowBackendModelRead: true });

  const withoutFlag = await httpRequest(port, 'POST', '/credentials', {
    token: TOKEN_A,
    body: { ref: 'OTHER_SECRET', value: 'another-secret', extraField: 'ignored' },
  });
  assert.equal(withoutFlag.status, 200);
  assert.deepEqual(withoutFlag.json, { ok: true, ref: 'OTHER_SECRET', configured: true });
  assert.equal(withoutFlag.text.includes('another-secret'), false);
  assert.equal(fake.state.credentialCalls[1].ref, 'OTHER_SECRET');
  assert.equal(fake.state.credentialCalls[1].value, 'another-secret');
  assert.equal(fake.state.credentialCalls[1].allowBackendModelRead, undefined);

  // Credentials are never pushed over the realtime WS channel.
  await delay(80);
  assert.equal(client.all.length, framesAfterSnapshot);

  // Unauthenticated / wrong-token attempts never reach the host.
  const callsBefore = fake.state.credentialCalls.length;
  const noAuth = await httpRequest(port, 'POST', '/credentials', { body: { ref: 'A_B', value: 'x' } });
  assert.equal(noAuth.status, 401);
  const wrongToken = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_B, body: { ref: 'A_B', value: 'x' } });
  assert.equal(wrongToken.status, 401);
  assert.equal(fake.state.credentialCalls.length, callsBefore);

  const wrongMethod = await httpRequest(port, 'GET', '/credentials', { token: TOKEN_A });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
});

test('POST /credentials：Content-Type/JSON/字段/64KB 上限校验，host 错误脱敏且绝不回显 value', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });
  const secret = 'TopSecret-9f8e7d6c5b4a';

  const wrongType = await httpRequest(port, 'POST', '/credentials', {
    token: TOKEN_A,
    rawBody: JSON.stringify({ ref: 'MY_SECRET', value: secret }),
    contentType: 'text/plain',
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error.code, 'unsupported-media-type');

  const malformed = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_A, rawBody: '{bad json', contentType: 'application/json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'invalid-json');

  const cases = [
    [{ ref: '1BAD_REF', value: 'x' }, 'invalid-ref'],
    [{ ref: 'has-dash', value: 'x' }, 'invalid-ref'],
    [{ ref: '', value: 'x' }, 'invalid-ref'],
    [{ ref: 'A'.repeat(129), value: 'x' }, 'invalid-ref'],
    [{ ref: 'MY_SECRET' }, 'invalid-value'],
    [{ ref: 'MY_SECRET', value: '' }, 'invalid-value'],
    [{ ref: 'MY_SECRET', value: '   ' }, 'invalid-value'],
    [{ ref: 'MY_SECRET', value: 123 }, 'invalid-value'],
    [{ ref: 'MY_SECRET', value: 'x'.repeat(8193) }, 'invalid-value'],
    [{ ref: 'MY_SECRET', value: 'x', allowBackendModelRead: 'yes' }, 'bad-request'],
  ];
  for (const [body, code] of cases) {
    const response = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_A, body });
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 80)}`);
    assert.equal(response.json.error.code, code);
  }
  // Credentials body limit is 64 KiB (smaller than the 1 MiB limit of other routes).
  const oversizedBody = JSON.stringify({ ref: 'MY_SECRET', value: 'x', padding: 'p'.repeat(70 * 1024) });
  const oversized = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_A, rawBody: oversizedBody, contentType: 'application/json' });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.error.code, 'payload-too-large');
  assert.equal(fake.state.credentialCalls.length, 0);

  // Host rejects with a coded error whose message contains the submitted secret: it must be scrubbed.
  fake.state.credentialError = Object.assign(new Error(`cannot save ${secret} here`), { code: 'save-failed' });
  const rejected = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_A, body: { ref: 'MY_SECRET', value: secret } });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.json.ok, false);
  assert.equal(rejected.json.error.code, 'save-failed');
  assert.equal(rejected.text.includes(secret), false);
  assert.equal(rejected.json.error.message.includes('***'), true);
  assert.equal(rejected.text.includes('host-return-must-not-leak'), false);

  // Uncoded host errors become a generic 500 without leaking internals.
  fake.state.credentialError = new Error(`disk exploded while writing ${secret}`);
  const failed = await httpRequest(port, 'POST', '/credentials', { token: TOKEN_A, body: { ref: 'MY_SECRET', value: secret } });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.error.code, 'credential-save-failed');
  assert.equal(failed.text.includes(secret), false);
  assert.equal(failed.text.includes('disk exploded'), false);
  fake.state.credentialError = null;
});

/* -------------------------------------------------------------------------- */
/* Control + HTTP hygiene                                                     */
/* -------------------------------------------------------------------------- */

test('HTTP 控制端点：mute/interrupt 正常路径，Content-Type/字段/1MB 上限校验，405/404/401 顺序', async () => {
  const { fake, port } = await makeGateway();

  const muted = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, body: { muted: true } });
  assert.equal(muted.status, 200);
  assert.deepEqual(muted.json, { ok: true, muted: true, scope: 'all' });
  const unmuted = await httpRequest(port, 'POST', '/control/mute', {
    token: TOKEN_A,
    rawBody: JSON.stringify({ muted: false }),
    contentType: 'application/json; charset=utf-8',
  });
  assert.equal(unmuted.status, 200);
  assert.equal(unmuted.json.ok, true);
  assert.equal(unmuted.json.muted, false);
  assert.deepEqual(fake.state.muteCalls, [true, false]);

  for (const body of [{}, { muted: 'yes' }, { muted: 1 }, [], 'true', 'null']) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const bad = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, rawBody: raw, contentType: 'application/json' });
    assert.equal(bad.status, 400, `expected 400 for ${raw}`);
    assert.equal(bad.json.error.code, 'bad-request');
  }
  const wrongType = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, rawBody: '{"muted":true}', contentType: 'text/plain' });
  assert.equal(wrongType.status, 415);
  const noType = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, rawBody: '{"muted":true}', contentType: 'application/x-www-form-urlencoded' });
  assert.equal(noType.status, 415);
  const malformed = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, rawBody: '{oops', contentType: 'application/json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'invalid-json');
  const empty = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, rawBody: '', contentType: 'application/json' });
  assert.equal(empty.status, 400);
  assert.equal(fake.state.muteCalls.length, 2);

  // interrupt accepts {} or an empty body; non-object bodies are rejected.
  const interrupt1 = await httpRequest(port, 'POST', '/control/interrupt', { token: TOKEN_A, body: {} });
  assert.equal(interrupt1.status, 200);
  assert.deepEqual(interrupt1.json, { ok: true });
  const interrupt2 = await httpRequest(port, 'POST', '/control/interrupt', { token: TOKEN_A, rawBody: '', contentType: 'application/json' });
  assert.equal(interrupt2.status, 200);
  assert.equal(fake.state.interruptions, 2);
  for (const raw of ['[]', '"x"', '1']) {
    const bad = await httpRequest(port, 'POST', '/control/interrupt', { token: TOKEN_A, rawBody: raw, contentType: 'application/json' });
    assert.equal(bad.status, 400);
  }
  assert.equal(fake.state.interruptions, 2);

  // Non-credential routes allow bodies up to 1 MiB, then 413.
  const bigButAllowed = await httpRequest(port, 'POST', '/control/mute', {
    token: TOKEN_A,
    body: { muted: true, padding: 'x'.repeat(900 * 1024) },
  });
  assert.equal(bigButAllowed.status, 200);
  const tooBig = await httpRequest(port, 'POST', '/control/mute', {
    token: TOKEN_A,
    body: { muted: true, padding: 'x'.repeat(1100 * 1024) },
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.error.code, 'payload-too-large');
  assert.equal(fake.state.muteCalls.length, 3);

  // Method / route errors: auth is checked before routing.
  for (const [method, path, allow] of [
    ['GET', '/control/mute', 'POST'],
    ['GET', '/control/interrupt', 'POST'],
    ['POST', '/state', 'GET'],
    ['POST', '/interactions', 'GET'],
  ]) {
    const wrongMethod = await httpRequest(port, method, path, { token: TOKEN_A, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(wrongMethod.status, 405, `${method} ${path}`);
    assert.equal(wrongMethod.json.error.code, 'method-not-allowed');
    assert.equal(wrongMethod.headers.get('allow'), allow);
  }
  const unknownAuthed = await httpRequest(port, 'GET', '/definitely-not-a-route', { token: TOKEN_A });
  assert.equal(unknownAuthed.status, 404);
  assert.equal(unknownAuthed.json.error.code, 'not-found');
  const unknownAnon = await httpRequest(port, 'GET', '/definitely-not-a-route');
  assert.equal(unknownAnon.status, 401);
  const postUnknownAnon = await httpRequest(port, 'POST', '/credentials', { body: { ref: 'A_B', value: 'x' } });
  assert.equal(postUnknownAnon.status, 401);
  assert.equal(fake.state.credentialCalls.length, 0);
});

test('HTTP /control/call.start：idle 时触发 host.startCall 并返回 state 快照；已 active 时幂等加入 alreadyActive=true', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });

  // Bearer auth and method are enforced before the host hook is touched.
  const anon = await httpRequest(port, 'POST', '/control/call.start', { body: {} });
  assert.equal(anon.status, 401);
  const wrongMethod = await httpRequest(port, 'GET', '/control/call.start', { token: TOKEN_A });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const wrongType = await httpRequest(port, 'POST', '/control/call.start', {
    token: TOKEN_A,
    rawBody: '{}',
    contentType: 'text/plain',
  });
  assert.equal(wrongType.status, 415);
  assert.equal(fake.state.callStartCalls.length, 0);

  // Body validation: {} / empty allowed; non-objects, malformed JSON and bad sessionId rejected.
  for (const raw of ['[]', '"x"', '1', 'null']) {
    const bad = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, rawBody: raw, contentType: 'application/json' });
    assert.equal(bad.status, 400, raw);
    assert.equal(bad.json.error.code, 'bad-request');
  }
  const malformed = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, rawBody: '{oops', contentType: 'application/json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'invalid-json');
  for (const body of [{ sessionId: '' }, { sessionId: '   ' }, { sessionId: 5 }, { sessionId: 'x'.repeat(513) }]) {
    const bad = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body });
    assert.equal(bad.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(bad.json.error.code, 'bad-request');
  }
  assert.equal(fake.state.callStartCalls.length, 0);

  // Host idle: this request starts the single MOSS call and returns the state snapshot.
  const started = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(started.status, 200);
  assert.deepEqual(started.json, { ok: true, state: 'attached', alreadyActive: false });
  assert.deepEqual(fake.state.callStartCalls, [{}]);
  assert.equal(fake.state.callState, 'attached');

  // Empty body is accepted like /control/interrupt; while live the call is only joined.
  const joined = await httpRequest(port, 'POST', '/control/call.start', {
    token: TOKEN_A,
    rawBody: '',
    contentType: 'application/json',
  });
  assert.equal(joined.status, 200);
  assert.deepEqual(joined.json, { ok: true, state: 'attached', alreadyActive: true });
  assert.equal(fake.state.callStartCalls.length, 2);

  // Every live state counts as already active; idle/error/offline trigger a new start.
  for (const live of ['connecting', 'paused', 'reconnecting']) {
    fake.state.callState = live;
    const res = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, state: live, alreadyActive: true }, live);
  }
  fake.state.callState = 'attached';
  for (const dead of ['idle', 'error', 'offline']) {
    fake.state.callState = dead;
    const res = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
    assert.equal(res.status, 200, dead);
    assert.deepEqual(res.json, { ok: true, state: 'attached', alreadyActive: false }, dead);
  }

  // Optional sessionId (trimmed) reaches host.startCall; the default body sends {}.
  fake.state.callState = 'idle';
  const withSession = await httpRequest(port, 'POST', '/control/call.start', {
    token: TOKEN_A,
    body: { sessionId: '  sess-1  ' },
  });
  assert.equal(withSession.status, 200);
  assert.deepEqual(fake.state.callStartCalls.at(-1), { sessionId: 'sess-1' });
});

test('HTTP /control/call.start 并发与失败：并发第二次 alreadyActive=true；Host 抛错→502 脱敏；未实现→501 不假装已连接', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });

  // Concurrent callers while the first start is still connecting: the second joins the same call.
  let release;
  fake.state.startCallGate = new Promise((resolve) => {
    release = resolve;
  });
  const firstPromise = httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  await waitUntil(() => fake.state.callState === 'connecting', 2000, 'host entered connecting');
  const secondPromise = httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  release();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ok: true, state: 'attached', alreadyActive: false });
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, { ok: true, state: 'attached', alreadyActive: true });
  assert.equal(fake.state.callStartCalls.length, 2);
  fake.state.startCallGate = null;

  // Host rejects the start: 502 call-start-failed with a clipped, token-masked reason.
  fake.state.callState = 'idle';
  fake.state.startCallError = new Error('缺少 MOSS API Key（mlg_supersecretvalue_0123456789）');
  const failed = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.error.code, 'call-start-failed');
  assert.equal(failed.json.error.message.includes('MOSS API Key'), true);
  assert.equal(failed.text.includes('mlg_supersecretvalue_0123456789'), false);
  assert.equal(failed.json.error.message.includes('mlg_***'), true);
  fake.state.startCallError = new Error('m'.repeat(1000));
  const clipped = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(clipped.status, 502);
  assert.equal(clipped.json.error.message.length, 300);
  fake.state.startCallError = new Error('');
  const fallback = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(fallback.status, 502);
  assert.equal(fallback.json.error.message, 'Host 无法开始通话');
  fake.state.startCallError = null;
  assert.equal(fake.state.callState, 'idle');

  // A host port without startCall is reported as 501 (an old/limited host must not look connected).
  const oldFake = createFakeHost();
  delete oldFake.host.startCall;
  const oldGateway = await makeGateway({ fake: oldFake });
  const notImplemented = await httpRequest(oldGateway.port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(notImplemented.status, 501);
  assert.equal(notImplemented.json.error.code, 'not-implemented');
  assert.equal(oldFake.state.callState, 'idle');
});

test('HTTP /control/call.stop：默认只断调用方自身，绝不调用 host.stopCall；仅 stopHost:true 才结束 Host 通话', async () => {
  const fake = createFakeHost();
  fake.state.callState = 'attached';
  const { port } = await makeGateway({ fake });

  const anon = await httpRequest(port, 'POST', '/control/call.stop', { body: {} });
  assert.equal(anon.status, 401);
  const wrongMethod = await httpRequest(port, 'GET', '/control/call.stop', { token: TOKEN_A });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const wrongType = await httpRequest(port, 'POST', '/control/call.stop', {
    token: TOKEN_A,
    rawBody: '{}',
    contentType: 'text/plain',
  });
  assert.equal(wrongType.status, 415);
  for (const raw of ['[]', '"x"', '1', 'null', '{oops']) {
    const bad = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, rawBody: raw, contentType: 'application/json' });
    assert.equal(bad.status, 400, raw);
  }
  for (const body of [{ stopHost: 'yes' }, { stopHost: 1 }, { stopHost: null }]) {
    const bad = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body });
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal(bad.json.error.code, 'bad-request');
  }
  assert.equal(fake.state.callStopCalls.length, 0);
  assert.equal(fake.state.callState, 'attached');

  // Phone hang-up path: {}, {stopHost:false} and an empty body all leave the Host call running.
  const noop = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: {} });
  assert.equal(noop.status, 200);
  assert.deepEqual(noop.json, { ok: true, stopped: false, state: 'attached' });
  const explicitFalse = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: false } });
  assert.equal(explicitFalse.status, 200);
  assert.deepEqual(explicitFalse.json, { ok: true, stopped: false, state: 'attached' });
  const empty = await httpRequest(port, 'POST', '/control/call.stop', {
    token: TOKEN_A,
    rawBody: '',
    contentType: 'application/json',
  });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, stopped: false, state: 'attached' });
  assert.equal(fake.state.callStopCalls.length, 0, 'default call.stop must never call host.stopCall');
  assert.equal(fake.state.callState, 'attached');

  // Explicit stopHost:true is the only path that calls host.stopCall.
  const stopped = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.json, { ok: true, stopped: true, state: 'idle' });
  assert.equal(fake.state.callStopCalls.length, 1);
  assert.equal(fake.state.callState, 'idle');

  // Already idle: host reports stopped=false, still 200.
  const again = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { ok: true, stopped: false, state: 'idle' });
  assert.equal(fake.state.callStopCalls.length, 2);

  // Host stopCall failure → 502 call-stop-failed (masked/clipped).
  fake.state.callState = 'attached';
  fake.state.stopCallError = new Error('teardown exploded mlg_anothersecret_0123456789');
  const stopFailed = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(stopFailed.status, 502);
  assert.equal(stopFailed.json.error.code, 'call-stop-failed');
  assert.equal(stopFailed.text.includes('mlg_anothersecret_0123456789'), false);
  fake.state.stopCallError = null;

  // Without the optional port hooks: default still succeeds without stopping; explicit stopHost → 501.
  const oldFake = createFakeHost();
  oldFake.state.callState = 'attached';
  delete oldFake.host.stopCall;
  const oldGateway = await makeGateway({ fake: oldFake });
  const defaultOld = await httpRequest(oldGateway.port, 'POST', '/control/call.stop', { token: TOKEN_A, body: {} });
  assert.equal(defaultOld.status, 200);
  assert.deepEqual(defaultOld.json, { ok: true, stopped: false, state: 'attached' });
  const explicitOld = await httpRequest(oldGateway.port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(explicitOld.status, 501);
  assert.equal(explicitOld.json.error.code, 'not-implemented');
  assert.equal(oldFake.state.callState, 'attached');
});

test('M-2/M-3 state 帧携带 callEpoch/callId/recoverable；call.start 返回 callEpoch；call.stop expectedEpoch 不匹配时忽略迟到 stop', async () => {
  const fake = createFakeHost();
  fake.state.hostStatus = { callEpoch: 5, callId: 'call-5', recoverable: false };
  const { port } = await makeGateway({ fake });
  const client = await openAuthed(port);

  // Reconnect snapshot carries the generation + recoverable metadata (M-2/M-3).
  const snap = client.all.find((frame) => frame.type === 'state');
  assert.deepEqual(snap, stateFrameFor('idle', 1, false, { callEpoch: 5, callId: 'call-5', recoverable: false }));
  // A recoverable reconfigure backoff is broadcast as reconnecting + recoverable:true — never error.
  fake.emitState('reconnecting', { callEpoch: 5, callId: 'call-5', recoverable: true });
  const recoverableFrame = await client.waitFor((frame) => frame.type === 'state' && frame.state === 'reconnecting');
  assert.deepEqual(recoverableFrame, stateFrameFor('reconnecting', 1, false, { callEpoch: 5, callId: 'call-5', recoverable: true }));
  fake.emitState('attached', { callEpoch: 5, callId: 'call-5', recoverable: false });
  const attachedFrame = await client.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');
  assert.deepEqual(attachedFrame, stateFrameFor('attached', 1, false, { callEpoch: 5, callId: 'call-5', recoverable: false }));

  // call.start exposes the call generation the client must echo when hanging up.
  fake.emitState('idle'); // back to idle so the request starts a fresh (fake) call
  const started = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(started.status, 200);
  assert.equal(started.json.ok, true);
  assert.equal(started.json.state, 'attached');
  assert.equal(started.json.alreadyActive, false);
  assert.equal(started.json.callEpoch, 5);
  assert.equal(started.json.callId, 'call-5');
  assert.equal(fake.state.callState, 'attached');

  // A late stop bound to an older epoch must NOT stop the current call.
  const late = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true, expectedEpoch: 4 } });
  assert.equal(late.status, 200);
  assert.deepEqual(late.json, { ok: true, stopped: false, reason: 'epoch-mismatch', state: 'attached', callEpoch: 5 });
  assert.equal(fake.state.callState, 'attached', 'the mismatched stop leaves the new call running');
  assert.equal(fake.state.callStopCalls.length, 1);
  assert.deepEqual(fake.state.callStopCalls[0], { expectedEpoch: 4 }, 'expectedEpoch is forwarded to host.stopCall');

  // Invalid expectedEpoch is a bad request and never reaches the host.
  for (const expectedEpoch of [-1, 1.5, '5', null, Number.NaN]) {
    const bad = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true, expectedEpoch } });
    // NaN is not representable in JSON (becomes null); both must be rejected.
    assert.equal(bad.status, 400, String(expectedEpoch));
    assert.equal(bad.json.error.code, 'bad-request');
  }
  assert.equal(fake.state.callStopCalls.length, 1, 'invalid expectedEpoch never calls host.stopCall');

  // The matching epoch stops the call as before.
  const matched = await httpRequest(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true, expectedEpoch: 5 } });
  assert.equal(matched.status, 200);
  assert.deepEqual(matched.json, { ok: true, stopped: true, state: 'idle', callEpoch: 5 });
  assert.equal(fake.state.callState, 'idle');
  assert.deepEqual(fake.state.callStopCalls[1], { expectedEpoch: 5 });
  client.close();
});

test('双向挂断同步：真实 RemoteGateway + 真实 ws，手机 HTTP call.stop 后 PC 的 ticket 连接收到 tailored state idle；PC 侧结束后手机 token 连接收到 idle', async () => {
  const fake = createFakeHost();
  fake.state.callState = 'attached';
  fake.state.hostStatus = { callEpoch: 9, callId: 'call-9', recoverable: false };
  const tokens = createTokens();
  const tickets = new AudioTicketStore();
  const { port } = await makeGateway({ fake, tokens, gateway: { audioTickets: tickets } });

  // One real token-authenticated WS (the phone) and one real loopback ticket WS (the PC).
  const ticket = tickets.issue();
  const pc = await connectWs(wsUrl(port), { protocols: ['moss-concertante.v1', `ticket.${ticket.ticket}`] });
  const pcSnapshot = await pc.waitFor((frame) => frame.type === 'state');
  assert.equal(pcSnapshot.state, 'attached');
  assert.equal(pcSnapshot.callEpoch, 9);
  const phone = await openAuthed(port, TOKEN_A);
  // openAuthed() already consumed the initial snapshot state frame from the buffer;
  // every received frame stays in `all`.
  const phoneSnapshot = phone.all.find((frame) => frame.type === 'state' && frame.state === 'attached');
  assert.ok(phoneSnapshot, 'phone snapshot state frame carries attached');
  assert.notEqual(phoneSnapshot.connectionId, pcSnapshot.connectionId, 'each connection has its own tailored frame');

  // The PC explicitly mutes its own microphone first: the hang-up idle frames must
  // stay tailored (PC explicitMuted:true, phone explicitMuted:false).
  pc.send({ type: 'mute', muted: true });
  const pcMuted = await pc.waitFor((frame) => frame.type === 'state' && frame.explicitMuted === true);
  assert.equal(pcMuted.muted, true);
  const phoneAfterPcMute = await phone.waitFor((frame) => frame.type === 'state');
  assert.equal(phoneAfterPcMute.explicitMuted, false, 'PC mute never leaks into the phone frame');
  assert.equal(phoneAfterPcMute.muted, false);

  // Phone explicit hang-up: POST /control/call.stop {stopHost:true} over real HTTP.
  const stop = await httpRequest(port, 'POST', '/control/call.stop', {
    token: TOKEN_A,
    body: { stopHost: true, expectedEpoch: 9 },
  });
  assert.equal(stop.status, 200);
  assert.equal(stop.headers.get('connection'), 'close');
  assert.deepEqual(stop.json, { ok: true, stopped: true, state: 'idle', callEpoch: 9 });
  assert.deepEqual(fake.state.callStopCalls, [{ expectedEpoch: 9 }], 'the phone request reaches host.stopCall');
  const pcIdle = await pc.waitFor((frame) => frame.type === 'state' && frame.state === 'idle');
  const phoneIdle = await phone.waitFor((frame) => frame.type === 'state' && frame.state === 'idle');
  assert.equal(pcIdle.connectionId, pcSnapshot.connectionId);
  assert.equal(phoneIdle.connectionId, phoneSnapshot.connectionId);
  assert.equal(pcIdle.explicitMuted, true, 'PC keeps its own mute in the idle frame');
  assert.equal(pcIdle.muted, true);
  assert.equal(phoneIdle.explicitMuted, false);
  assert.equal(phoneIdle.muted, false);

  // Reverse direction: start the next shared call, then end it on the PC's behalf
  // (production RPC call.stop -> manager.stopCall() without expectedEpoch). The
  // phone's token connection must be pushed the terminal idle state too.
  const restart = await httpRequest(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(restart.status, 200);
  assert.equal(restart.headers.get('connection'), 'close');
  assert.equal(restart.json.state, 'attached');
  await phone.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');
  await pc.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');
  const pcStop = await fake.host.stopCall();
  assert.equal(pcStop.stopped, true);
  const phoneIdleAgain = await phone.waitFor((frame) => frame.type === 'state' && frame.state === 'idle');
  const pcIdleAgain = await pc.waitFor((frame) => frame.type === 'state' && frame.state === 'idle');
  assert.equal(phoneIdleAgain.connectionId, phoneSnapshot.connectionId);
  assert.equal(pcIdleAgain.connectionId, pcSnapshot.connectionId);
  pc.close();
  phone.close();
});

test('成功的写操作 POST 响应带 Connection: close 且服务端关闭套接字；只读 GET /state 保留 keep-alive', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });

  // Real keep-alive agent: the socket must be closed by the gateway after the
  // successful /control/call.start response, so no client pool can reuse it for
  // the later single-shot hang-up request.
  const started = await httpPostWaitSocketClose(port, '/control/call.start', TOKEN_A, {});
  assert.equal(started.status, 200);
  assert.equal(started.headers.connection, 'close');
  assert.equal(JSON.parse(started.text).state, 'attached');

  // Every successful mutating endpoint gets the same treatment.
  for (const [path, body] of [
    ['/control/call.stop', { stopHost: true }],
    ['/control/interrupt', {}],
    ['/control/mute', { muted: true }],
  ]) {
    const result = await httpPostWaitSocketClose(port, path, TOKEN_A, body);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.connection, 'close', `${path} must advertise Connection: close`);
    assert.equal(JSON.parse(result.text).ok, true, path);
  }

  // Read-only polling endpoints keep keep-alive: no forced close on /state.
  const state = await httpRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 200);
  assert.notEqual(state.headers.get('connection'), 'close');

  // The low-frequency GET the Android client can call must also close, so no
  // old-APK connection pool keeps a server-closed idle socket from any endpoint
  // the phone actually uses.
  const interactions = await httpRequest(port, 'GET', '/interactions', { token: TOKEN_A });
  assert.equal(interactions.status, 200);
  assert.equal(interactions.headers.get('connection'), 'close');
});

test('非 2xx 错误响应同样带 Connection: close 且服务端关闭套接字（401/400/404/405/409/415/501/502）', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });
  const questionAnswer = { kind: 'question', answers: [{ id: 'q1', selected: ['A'] }] };
  const cases = [
    { name: '401 unauthorized', method: 'POST', path: '/control/call.stop', options: { body: {} }, status: 401, code: 'unauthorized' },
    { name: '400 invalid-ref', method: 'POST', path: '/credentials', options: { token: TOKEN_A, body: { ref: '1BAD_REF', value: 'x' } }, status: 400, code: 'invalid-ref' },
    { name: '400 invalid-json', method: 'POST', path: '/control/call.stop', options: { token: TOKEN_A, rawBody: '{oops', contentType: 'application/json' }, status: 400, code: 'invalid-json' },
    { name: '404 not-found', method: 'POST', path: '/no-such-endpoint', options: { token: TOKEN_A, body: {} }, status: 404, code: 'not-found' },
    { name: '405 method-not-allowed', method: 'GET', path: '/control/call.stop', options: { token: TOKEN_A }, status: 405, code: 'method-not-allowed' },
    { name: '409 interaction-not-pending', method: 'POST', path: '/interactions/missing/answer', options: { token: TOKEN_A, body: questionAnswer }, status: 409, code: 'interaction-not-pending' },
    { name: '415 unsupported-media-type', method: 'POST', path: '/credentials', options: { token: TOKEN_A, rawBody: '{}', contentType: 'text/plain' }, status: 415, code: 'unsupported-media-type' },
  ];
  for (const item of cases) {
    const result = await httpRequestWaitSocketClose(port, item.method, item.path, item.options);
    assert.equal(result.status, item.status, item.name);
    assert.equal(result.headers.connection, 'close', `${item.name} must advertise Connection: close`);
    assert.equal(JSON.parse(result.text).error.code, item.code, item.name);
  }

  // 502 from a host failure on call.start / call.stop.
  fake.state.startCallError = new Error('start exploded');
  const startFailed = await httpRequestWaitSocketClose(port, 'POST', '/control/call.start', { token: TOKEN_A, body: {} });
  assert.equal(startFailed.status, 502);
  assert.equal(startFailed.headers.connection, 'close');
  assert.equal(JSON.parse(startFailed.text).error.code, 'call-start-failed');
  fake.state.startCallError = null;

  fake.state.callState = 'attached';
  fake.state.stopCallError = new Error('stop exploded');
  const stopFailed = await httpRequestWaitSocketClose(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(stopFailed.status, 502);
  assert.equal(stopFailed.headers.connection, 'close');
  assert.equal(JSON.parse(stopFailed.text).error.code, 'call-stop-failed');
  fake.state.stopCallError = null;

  // 501 when the host port does not implement stopCall.
  delete fake.host.stopCall;
  const notImplemented = await httpRequestWaitSocketClose(port, 'POST', '/control/call.stop', { token: TOKEN_A, body: { stopHost: true } });
  assert.equal(notImplemented.status, 501);
  assert.equal(notImplemented.headers.connection, 'close');
  assert.equal(JSON.parse(notImplemented.text).error.code, 'not-implemented');

  // 403 forbidden-origin and 429 throttled (separate gateway: throttling is per source).
  const guarded = await makeGateway({
    gateway: { allowedOrigins: ['https://app.example'], authFailureLimit: 1, authFailureCooldownMs: 60_000 },
  });
  const forbidden = await httpRequestWaitSocketClose(guarded.port, 'GET', '/state', {
    token: TOKEN_A,
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.connection, 'close');
  assert.equal(JSON.parse(forbidden.text).error.code, 'forbidden-origin');

  const badToken = await httpRequestWaitSocketClose(guarded.port, 'GET', '/state', { token: 'mlg_wrong_token_0123456789' });
  assert.equal(badToken.status, 401);
  assert.equal(badToken.headers.connection, 'close');
  const throttled = await httpRequestWaitSocketClose(guarded.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.connection, 'close');
  assert.equal(JSON.parse(throttled.text).error.code, 'too-many-requests');
});

/* -------------------------------------------------------------------------- */
/* Token revocation                                                           */
/* -------------------------------------------------------------------------- */

test('令牌吊销即时生效：HTTP 立即 401，已建立 WS 在下一条入站消息时以 4401 断开', async () => {
  const tokens = createTokens();
  const { gateway, fake, port } = await makeGateway({ tokens, gateway: { inboundTokenCheckIntervalMs: 0 } });
  const client = await openAuthed(port);
  client.send({ type: 'ping', t: 1 });
  await client.waitFor((frame) => frame.type === 'pong');
  client.send({ type: 'mute', muted: true });
  await waitUntil(() => client.all.some((frame) => frame.type === 'state' && frame.muted === true), 2000, 'per-connection mute handled before revocation');
  assert.equal(fake.state.muteCalls.length, 0, 'WS mute is per-connection');

  tokens.revoke(TOKEN_A);

  // Every new HTTP request verifies again.
  const afterRevoke = await httpRequest(port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.json.error.code, 'unauthorized');
  // A fresh WS handshake is refused with 401.
  await assert.rejects(
    connectWs(wsUrl(port), { headers: { Authorization: `Bearer ${TOKEN_A}` } }),
    (error) => error.statusCode === 401,
  );

  // The already-established socket is closed with 4401 on its next inbound message.
  client.send({ type: 'ping', t: 2 });
  const closed = await client.waitClose(2000);
  assert.equal(closed.code, 4401);
  assert.equal(closed.reason, 'unauthorized');
  await waitUntil(() => gateway.getStats().connections === 0, 2000, 'revoked connection removed');
});

test('令牌吊销：空闲 WS 由定时复查以 4401 断开，未吊销的其他令牌连接不受影响', async () => {
  const tokens = createTokens([TOKEN_A, TOKEN_B]);
  const { gateway, port } = await makeGateway({
    tokens,
    gateway: { tokenRecheckIntervalMs: 30, inboundTokenCheckIntervalMs: 60_000 },
  });
  const victim = await openAuthed(port, TOKEN_A);
  const survivor = await openAuthed(port, TOKEN_B);

  tokens.revoke(TOKEN_A);

  const closed = await victim.waitClose(2000);
  assert.equal(closed.code, 4401);
  await waitUntil(() => gateway.getStats().connections === 1, 2000, 'only survivor remains');

  // Let several re-check ticks pass: the valid token's connection stays open and usable.
  await delay(120);
  assert.equal(survivor.closed, null);
  survivor.send({ type: 'ping', t: 9 });
  assert.deepEqual(await survivor.waitFor((frame) => frame.type === 'pong'), { type: 'pong', t: 9 });
  assert.equal(gateway.getStats().connections, 1);
});

/* -------------------------------------------------------------------------- */
/* Backpressure                                                               */
/* -------------------------------------------------------------------------- */

test('背压：慢客户端时丢弃最旧未发音频块并计数，audioEnd 不丢，恢复后按序送达', async () => {
  const { gateway, fake, port } = await makeGateway({
    gateway: { audioBackpressureBytes: 1, maxQueuedAudioChunks: 2 },
  });
  const client = await openAuthed(port);
  client.ws._socket.pause(); // stop reading: kernel + ws send buffers fill up

  let emitted = 0;
  let sawDrops = false;
  for (let i = 0; i < 1600 && !sawDrops; i++) {
    fake.emitAudio({
      data: Buffer.alloc(16 * 1024, i % 251),
      sampleRate: 24000,
      chunkId: `bp-${i}`,
      runId: 'run-bp',
      turnId: 'turn-bp',
      last: false,
    });
    emitted++;
    if (i % 8 === 7) {
      await delay(1);
      sawDrops = gateway.getStats().droppedAudioChunks > 0;
    }
  }
  assert.equal(sawDrops, true, 'expected backpressure drops while the client socket is paused');
  const statsDuring = gateway.getStats();
  assert.ok(statsDuring.droppedAudioChunks >= 1);
  assert.equal(statsDuring.connections, 1);

  // The final chunk and its audioEnd are offered while still congested: audioEnd is never shed.
  fake.emitAudio({
    data: Buffer.alloc(16 * 1024, 0x5a),
    sampleRate: 48000,
    chunkId: 'bp-final',
    runId: 'run-bp',
    turnId: 'turn-bp',
    last: true,
  });
  emitted++;
  await delay(40);
  const statsFinal = gateway.getStats();
  assert.ok(statsFinal.droppedAudioChunks >= statsDuring.droppedAudioChunks);
  assert.ok(statsFinal.sentAudioChunks + statsFinal.droppedAudioChunks <= emitted, 'sent + dropped never exceeds emitted');

  // Resume reading: the bounded queue drains and audioEnd arrives (even if the last audio chunk was dropped).
  client.ws._socket.resume();
  const end = await client.waitFor((frame) => frame.type === 'audioEnd', 6000);
  // M-4: the audioEnd reports how many chunks of this run were dropped for
  // this connection so the client suppresses a false playedRun.
  assert.equal(end.type, 'audioEnd');
  assert.equal(end.runId, 'run-bp');
  assert.ok(Number.isInteger(end.dropped) && end.dropped > 0, `audioEnd.dropped must be a positive integer (got ${String(end.dropped)})`);

  const audioFrames = client.all.filter((frame) => frame.type === 'audio');
  assert.ok(audioFrames.length < emitted, 'some audio frames were dropped');
  assert.equal(audioFrames.every((frame) => frame.runId === 'run-bp' && frame.turnId === 'turn-bp'), true);
  // Every received audio frame is valid base64 PCM16 of the emitted size; order is preserved (chunk ids ascend).
  let previous = -1;
  for (const frame of audioFrames) {
    assert.equal(Buffer.from(frame.data, 'base64').length, 16 * 1024);
    const index = frame.chunkId === 'bp-final' ? emitted - 1 : Number(frame.chunkId.slice(3));
    assert.ok(index > previous, `audio frames must arrive in emission order (${frame.chunkId})`);
    previous = index;
  }
  const finalFrame = audioFrames.find((frame) => frame.chunkId === 'bp-final');
  if (finalFrame) {
    assert.equal(finalFrame.last, true);
    assert.equal(finalFrame.sampleRate, 48000);
    assert.ok(client.all.indexOf(finalFrame) < client.all.indexOf(end));
  }
  // The last frame before audioEnd is either the final audio chunk or an earlier one (final audio was shed).
  const endIndex = client.all.indexOf(end);
  const beforeEnd = client.all.slice(0, endIndex).filter((frame) => frame.type === 'audio');
  assert.equal(beforeEnd.length, audioFrames.length);
  // After resuming, new audio flows normally again once the buffer has drained.
  await waitUntil(() => gateway.getStats().sentAudioChunks >= 1, 2000, 'sent counter');
  client.close();
  await client.waitClose(3000).catch(() => undefined);
});

test('M-4 背压逐连接 dropped：慢连接丢块后其 audioEnd 带 dropped>0，快连接的 audioEnd 保持 {type,runId}', async () => {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    audioBackpressureBytes: 0,
    maxQueuedAudioChunks: 2,
    maxQueuedAudioEndFrames: 8,
    maxQueuedAudioBytes: 1_000_000,
  });
  activeGateways.push(gateway);
  const slow = fakeConn(gateway);
  const fast = fakeConn(gateway);
  slow.ws.bufferedAmount = 10; // > audioBackpressureBytes (0): its queue never flushes
  fast.ws.bufferedAmount = 0; // flushes immediately

  for (let i = 0; i < 5; i += 1) {
    gateway.broadcastAudio({ data: Buffer.alloc(2048, i), sampleRate: 24000, chunkId: `m-${i}`, runId: 'run-m4', turnId: 't', last: false });
  }
  gateway.broadcastAudio({ data: Buffer.alloc(2048, 0x5a), sampleRate: 24000, chunkId: 'm-final', runId: 'run-m4', turnId: 't', last: true });
  assert.ok(gateway.getStats().droppedAudioChunks >= 4, 'the slow connection shed audio chunks');

  // Fast connection: every frame was flushed in order, audioEnd has no dropped field.
  const fastFrames = fast.sent.map((text) => JSON.parse(text));
  const fastEnd = fastFrames.find((frame) => frame.type === 'audioEnd');
  assert.deepEqual(fastEnd, { type: 'audioEnd', runId: 'run-m4' });

  // Slow connection: resume flushing; its audioEnd carries the per-connection dropped count.
  slow.ws.bufferedAmount = 0;
  gateway.shedAndFlush(slow.conn);
  const slowFrames = slow.sent.map((text) => JSON.parse(text));
  const slowEnd = slowFrames.find((frame) => frame.type === 'audioEnd');
  assert.equal(slowEnd?.type, 'audioEnd');
  assert.equal(slowEnd.runId, 'run-m4');
  assert.ok(Number.isInteger(slowEnd.dropped) && slowEnd.dropped >= 4, `slow audioEnd.dropped reflects shed chunks (got ${String(slowEnd?.dropped)})`);
  const slowAudio = slowFrames.filter((frame) => frame.type === 'audio');
  assert.ok(slowAudio.length < 6, 'some slow audio frames were dropped');
  // The dropped count is per run and cleared after it was reported.
  gateway.broadcastAudio({ data: Buffer.alloc(128, 1), sampleRate: 24000, chunkId: 'next-1', runId: 'run-next', turnId: 't', last: false });
  gateway.broadcastAudio({ data: Buffer.alloc(128, 2), sampleRate: 24000, chunkId: 'next-2', runId: 'run-next', turnId: 't', last: true });
  const slowNextEnd = slow.sent.map((text) => JSON.parse(text)).filter((frame) => frame.type === 'audioEnd').at(-1);
  assert.deepEqual(slowNextEnd, { type: 'audioEnd', runId: 'run-next' }, 'a later clean run has no dropped field');
  slow.conn.closed = true;
  fast.conn.closed = true;
  gateway.conns.delete(slow.conn);
  gateway.conns.delete(fast.conn);
});

test('L5: a mute that changes the selected source sends exactly one state frame per connection; lifting the global layer also sends one', async () => {
  const fake = createFakeHost();
  fake.state.callState = 'attached';
  const tokens = createTokens([TOKEN_A, TOKEN_B]);
  const { port } = await makeGateway({ fake, tokens });
  const a = await openAuthed(port, TOKEN_A);
  const b = await openAuthed(port, TOKEN_B);
  const idB = b.all.find((frame) => frame.type === 'state').connectionId;
  assert.ok(Number.isInteger(idB));
  await delay(80);
  const statesSince = (client, mark) => client.all.slice(mark).filter((frame) => frame.type === 'state');

  // Mute A: B becomes the unique unmuted connection, so refreshArbitration →
  // setSelectedConnection already broadcasts. The old code then broadcast the
  // same state frame a second time.
  const aMark = a.all.length;
  const bMark = b.all.length;
  a.send({ type: 'mute', muted: true });
  const selected = await b.waitFor((frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === idB, 2000);
  assert.equal(selected.uplink.mode, 'single');
  await delay(120);
  const aStates = statesSince(a, aMark);
  const bStates = statesSince(b, bMark);
  assert.equal(aStates.length, 1, `sender A gets exactly one state acknowledgement (got ${aStates.length})`);
  assert.equal(bStates.length, 1, `B gets exactly one state frame for the selection change (got ${bStates.length})`);
  assert.equal(aStates[0].uplink?.selectedConnectionId, idB);
  assert.equal(bStates[0].uplink?.selectedConnectionId, idB);

  // Global layer through the legacy HTTP endpoint (fake host has no manager
  // bridge): lifting global mute re-selects B while A stays explicitly muted.
  const muteRes = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, body: { muted: true } });
  assert.equal(muteRes.status, 200);
  await delay(80);
  const aMark2 = a.all.length;
  const bMark2 = b.all.length;
  const unmuteRes = await httpRequest(port, 'POST', '/control/mute', { token: TOKEN_A, body: { muted: false } });
  assert.equal(unmuteRes.status, 200);
  const reselected = await b.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === idB && frame.globalMuted === false,
    2000,
  );
  assert.equal(reselected.uplink.mode, 'single');
  await delay(120);
  assert.equal(statesSince(a, aMark2).length, 1, 'A gets exactly one state frame when global mute is lifted');
  assert.equal(statesSince(b, bMark2).length, 1, 'B gets exactly one state frame when global mute is lifted');
  a.close();
  b.close();
});

/* -------------------------------------------------------------------------- */
/* Transcript turn contract + uplink diagnostics                              */
/* -------------------------------------------------------------------------- */

test('transcript frame optional turn: user updated/draft/done/revised of one turn replace the same (role, turn) row live and in reconnect snapshot; wire carries turn string and never revision/final/runId; no-turn lines keep the old shape', async () => {
  const { fake, port } = await makeGateway();
  const first = await openAuthed(port);
  fake.emitState('attached');
  await first.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');

  // Draft carries a stale previous-turn prefix, then resets to shorter text.
  fake.emitTranscript({ role: 'user', text: '第一句。第二句', at: 100, turn: '2', final: false, revision: 0 });
  const draft1 = await first.waitFor((frame) => frame.type === 'transcript' && frame.turn === '2' && frame.text === '第一句。第二句');
  assert.deepEqual(draft1, { type: 'transcript', role: 'user', text: '第一句。第二句', at: 100, turn: '2' });
  fake.emitTranscript({ role: 'user', text: '第二句', at: 100, turn: '2', final: false, revision: 0 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '第二句');
  // done confirms the clean, longer final text of the same turn.
  fake.emitTranscript({ role: 'user', text: '第二句，补全句尾。', at: 100, turn: '2', final: true, revision: 1 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '第二句，补全句尾。');
  // revised replaces the confirmed row in place even with a different `at`/revision.
  fake.emitTranscript({ role: 'user', text: '第二句，修订后的文本。', at: 150, turn: '2', final: true, revision: 2 });
  const revised = await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '第二句，修订后的文本。');
  assert.deepEqual(revised, { type: 'transcript', role: 'user', text: '第二句，修订后的文本。', at: 150, turn: '2' });
  // A second independent turn is its own row.
  fake.emitTranscript({ role: 'user', text: '下一轮', at: 200, turn: '3', final: true, revision: 1 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.turn === '3');
  // Legacy line without turn keeps the exact historical wire shape.
  fake.emitTranscript({ role: 'user', text: '旧式无 turn', at: 400 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '旧式无 turn');

  const second = await openAuthed(port);
  await second.waitFor((frame) => frame.type === 'transcript' && frame.text === '旧式无 turn');
  const replayed = second.all.filter((frame) => frame.type === 'transcript');
  assert.deepEqual(replayed, [
    { type: 'transcript', role: 'user', text: '第二句，修订后的文本。', at: 150, turn: '2' },
    { type: 'transcript', role: 'user', text: '下一轮', at: 200, turn: '3' },
    { type: 'transcript', role: 'user', text: '旧式无 turn', at: 400 },
  ], 'snapshot replays only the newest text of each turn (no draft/final/revised stacking)');
  assert.equal('revision' in replayed[0], false, 'revision is internal and never reaches the wire');
  assert.equal('turn' in replayed[2], false, 'no-turn lines stay free of the turn field');
  first.close();
  second.close();
  await first.waitClose();
  await second.waitClose();
});

test('uplink diagnostics: per-connection received/accepted/forwardedToHost/bytes, rejected categories, seq gaps, structured sendAudioUp host result accounting and host report hook', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportGatewayUplinkDiagnostics = (summary) => reports.push(summary);
  const { gateway, port } = await makeGateway({ fake });
  let hostResult = { accepted: false, reason: 'muted' };
  fake.host.sendAudioUp = (pcm) => {
    fake.state.sentAudio.push(Buffer.from(pcm));
    if (hostResult === 'throw') throw new Error('host send boom');
    return hostResult;
  };
  const client = await openAuthed(port);
  const invalidErrors = () => client.all.filter((frame) => frame.type === 'error' && frame.code === 'audio-invalid').length;

  // seq 0 accepted; host reports structured rejection {accepted:false, reason:'muted'}.
  client.send(audioFrame(0, 640, 1));
  await waitUntil(() => fake.state.sentAudio.length === 1, 2000, 'seq 0 forwarded');
  // seq 3 jumps over 1 and 2: still accepted (gap stays legal), missingFrames += 2.
  client.send(audioFrame(3, 100, 2));
  await waitUntil(() => fake.state.sentAudio.length === 2, 2000, 'seq 3 forwarded');
  // Rejected frames (do not advance lastSeq).
  client.send({ type: 'audio', seq: -1, data: audioFrame(0).data });
  client.send({ type: 'audio', seq: 3, data: audioFrame(0).data });
  client.send({ type: 'audio', seq: 4, data: 'not base64 at all!' });
  client.send({ type: 'audio', seq: 4, data: Buffer.from('abc').toString('base64') });
  client.send({ type: 'audio', seq: 4, data: '' });
  client.send({ type: 'audio', seq: 4, data: Buffer.alloc(1026, 5).toString('base64') });
  await waitUntil(() => invalidErrors() === 4, 2000, 'four audio-invalid errors');
  await waitUntil(() => client.all.filter((frame) => frame.type === 'error' && frame.code === 'audio-seq').length === 1, 2000, 'audio-seq error');
  await waitUntil(() => client.all.filter((frame) => frame.type === 'error' && frame.code === 'bad-frame').length >= 1, 2000, 'bad-frame error');
  // seq 4 accepted, host returns boolean false; seq 5 accepted host returns true;
  // seq 6 accepted host throws; seq 7 accepted host returns structured reason.
  hostResult = false;
  client.send(audioFrame(4, 4, 3));
  await waitUntil(() => fake.state.sentAudio.length === 3, 2000, 'seq 4 forwarded');
  hostResult = true;
  client.send(audioFrame(5, 4, 4));
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'seq 5 forwarded');
  hostResult = 'throw';
  client.send(audioFrame(6, 4, 5));
  await waitUntil(() => fake.state.sentAudio.length === 5, 2000, 'seq 6 forwarded');
  await waitUntil(() => client.all.some((frame) => frame.type === 'error' && frame.code === 'internal'), 2000, 'internal error for host throw');
  hostResult = { accepted: false, reason: 'connectionReturnedFalse' };
  client.send(audioFrame(7, 4, 6));
  await waitUntil(() => fake.state.sentAudio.length === 6, 2000, 'seq 7 forwarded');

  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.received, 12, '6 valid + 6 rejected inbound audio frames');
  assert.equal(diag.accepted, 6);
  assert.equal(diag.forwardedToHost, 6);
  assert.equal(diag.bytes, 640 + 100 + 4 + 4 + 4 + 4);
  assert.deepEqual(diag.rejected, {
    seqNonInt: 1,
    seqNotIncreasing: 1,
    badBase64: 1,
    invalidLength: 1,
    empty: 1,
    oversized: 1,
    tokenCheckError: 0,
    closedOrDisposed: 0,
  });
  assert.equal(diag.gaps.gapsCount, 1);
  assert.equal(diag.gaps.missingFrames, 2);
  assert.equal(diag.gaps.maxGap, 2);
  assert.equal(typeof diag.gaps.lastGapAt, 'number');
  assert.deepEqual(diag.host, {
    accepted: 1,
    rejected: 4,
    rejectedByReason: { muted: 2, returnedFalse: 1, connectionReturnedFalse: 1 },
    threw: 1,
    unknown: 0,
  }, 'gateway accounts the structured/boolean sendAudioUp result and never treats forwarded as delivered');
  assert.equal(diag.connections.length, 1);
  assert.equal(diag.connections[0].open, true);
  assert.equal(diag.connections[0].lastSeq, 7);
  assert.deepEqual(diag.connections[0].counters, {
    received: diag.received,
    accepted: diag.accepted,
    forwardedToHost: diag.forwardedToHost,
    droppedByMute: 0,
    droppedByArbitration: 0,
    bytes: diag.bytes,
    rejected: diag.rejected,
    gaps: diag.gaps,
    host: diag.host,
  });
  // getStats() exposes the same snapshot under `uplink`.
  const statsUplink = gateway.getStats().uplink;
  assert.equal(statsUplink.received, 12);
  assert.deepEqual(statsUplink.rejected, diag.rejected);
  assert.deepEqual(statsUplink.host, diag.host);
  // The host hook received live snapshots, including the gap evidence.
  // M8: audio-path reports are now coalesced (~1/s), so wait for the trailing snapshot.
  await waitUntil(() => reports.length >= 1 && reports.at(-1).received === 12, 3000, 'coalesced host uplink diagnostics report');
  assert.equal(reports.at(-1).received, 12);
  assert.equal(reports.at(-1).gaps.missingFrames, 2);

  // Closed connection stays visible in the bounded history with open:false.
  client.close();
  await waitUntil(() => gateway.getUplinkDiagnostics().connections[0]?.open === false, 2000, 'closed connection snapshot');
  const afterClose = gateway.getUplinkDiagnostics();
  assert.equal(afterClose.connections.length, 1);
  assert.equal(typeof afterClose.connections[0].closedAt, 'number');
  assert.equal(afterClose.connections[0].counters.accepted, 6);
  assert.equal(reports.at(-1).connections[0].open, false);
});

test('H7 client-diagnostics: whitelist-sanitized Android report reaches host.reportClientDiagnostics; invalid frames are ignored silently (no bad-frame reply)', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  const base = {
    type: 'client-diagnostics',
    schema: 'moss-concertante/client-diagnostics/v1',
    v: 1,
    final: false,
    at: Date.now(),
    uptimeMs: 1234,
    uplink: { capturedFrames: 50, sentOk: 48, lastSeq: 47, allocatedSeq: -1, extraField: 'dropped' },
    capture: {
      phase: 'LIVE', active: true, framesProduced: 50, overrunSuspected: true, readDtMaxMs: 37,
      bufferedNewDroppedFrames: 3, duplicateDroppedFrames: 1, duplicateDroppedMs: 40,
      newCandidateTimeouts: 2, unusableCandidateFrames: 1, extraField: 9,
    },
  };
  client.send(base);
  await waitUntil(() => reports.length === 1, 2000, 'client-diagnostics forwarded');
  assert.equal(reports[0].schema, 'moss-concertante/client-diagnostics/v1');
  assert.equal(reports[0].v, 1);
  assert.equal(reports[0].final, false);
  assert.equal(reports[0].uptimeMs, 1234);
  assert.deepEqual(reports[0].uplink, { capturedFrames: 50, sentOk: 48, lastSeq: 47, allocatedSeq: -1 });
  assert.equal(Object.hasOwn(reports[0].uplink, 'extraField'), false, 'unknown fields are dropped');
  assert.equal(reports[0].capture.phase, 'LIVE');
  assert.equal(reports[0].capture.active, true);
  assert.equal(reports[0].capture.framesProduced, 50);
  assert.equal(reports[0].capture.overrunSuspected, true);
  assert.equal(reports[0].capture.readDtMaxMs, 37);
  assert.equal(reports[0].capture.bufferedNewDroppedFrames, 3);
  assert.equal(reports[0].capture.duplicateDroppedFrames, 1);
  assert.equal(reports[0].capture.duplicateDroppedMs, 40);
  assert.equal(reports[0].capture.newCandidateTimeouts, 2);
  assert.equal(reports[0].capture.unusableCandidateFrames, 1);
  assert.equal(Object.hasOwn(reports[0].capture, 'extraField'), false);
  // Newest frame replaces the previous report wholesale (cumulative counters).
  client.send({
    ...base,
    final: true,
    at: base.at + 2000,
    uptimeMs: 3234,
    uplink: { capturedFrames: 500, sentOk: 480, lastSeq: 479, allocatedSeq: 479 },
    capture: { phase: 'STOPPED', active: false, framesProduced: 500, overrunSuspected: 0 },
  });
  await waitUntil(() => reports.length === 2, 2000, 'second client-diagnostics forwarded');
  assert.equal(reports[1].final, true);
  assert.equal(reports[1].uplink.capturedFrames, 500);
  assert.equal(reports[1].uplink.lastSeq, 479);
  assert.equal(reports[1].capture.phase, 'STOPPED');
  // Invalid envelopes are ignored without any error frame back to the client.
  const acceptedBeforeInvalid = reports.length;
  client.send({ ...base, schema: 'wrong' });
  client.send({ ...base, v: 2 });
  client.send({ ...base, final: 'yes' });
  client.send({ ...base, at: -1 });
  client.send({ ...base, uptimeMs: -1 });
  client.send({ ...base, uplink: null });
  client.send({ ...base, capture: [] });
  client.send({ ...base, uplink: undefined });
  client.send({ type: 'client-diagnostics' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reports.length, acceptedBeforeInvalid, 'malformed envelopes were ignored (optional new capture keys stay optional when absent)');

  // N1: a single invalid/out-of-range known field only drops THAT field. Every
  // other counter (and capture phase) of the same frame is still delivered —
  // previously one bad counter discarded the whole diagnostics frame.
  client.send({
    ...base,
    final: false,
    at: base.at + 3000,
    uptimeMs: 6234,
    uplink: { capturedFrames: 600, sentOk: -5, lastSeq: 599, allocatedSeq: 1.5, dropBackpressure: 4, lastSeqBad: 1 },
    capture: {
      phase: 'LIVE',
      active: 'yes',
      framesProduced: 600,
      readDtMaxMs: 55,
      overrunCount: -1,
      newCandidateTimeouts: -1,
      bufferedNewDroppedFrames: 1.5,
      lastRebuildGapMs: -60001,
      lastRebuildOverlapMs: -1,
      overrunSuspected: 'maybe',
    },
  });
  await waitUntil(() => reports.length === acceptedBeforeInvalid + 1, 2000, 'per-field sanitized frame forwarded');
  const sanitized = reports.at(-1);
  assert.deepEqual(sanitized.uplink, { capturedFrames: 600, lastSeq: 599, dropBackpressure: 4 }, 'valid uplink fields survive invalid neighbours; unknown fields stay dropped');
  assert.equal(Object.hasOwn(sanitized.uplink, 'sentOk'), false, 'invalid uplink field itself is dropped');
  assert.equal(Object.hasOwn(sanitized.uplink, 'allocatedSeq'), false);
  assert.equal(Object.hasOwn(sanitized.uplink, 'lastSeqBad'), false);
  assert.equal(sanitized.capture.phase, 'LIVE', 'phase survives invalid counters');
  assert.equal(Object.hasOwn(sanitized.capture, 'active'), false, 'non-boolean active only drops itself');
  assert.equal(sanitized.capture.framesProduced, 600);
  assert.equal(sanitized.capture.readDtMaxMs, 55);
  assert.equal(sanitized.capture.overrunCount, -1, 'legit -1 counter is kept');
  assert.equal(Object.hasOwn(sanitized.capture, 'newCandidateTimeouts'), false);
  assert.equal(Object.hasOwn(sanitized.capture, 'bufferedNewDroppedFrames'), false);
  assert.equal(Object.hasOwn(sanitized.capture, 'lastRebuildGapMs'), false, 'below-floor legacy gap only drops that field');
  assert.equal(Object.hasOwn(sanitized.capture, 'lastRebuildOverlapMs'), false, 'negative overlap only drops that field');
  assert.equal(Object.hasOwn(sanitized.capture, 'overrunSuspected'), false);

  // N1 field contract: legacy raw negative gaps (make-before-break overlap) are
  // accepted down to -60000; the new non-negative overlap field is accepted;
  // the old -1 sentinel keeps working when lastRebuildOverlapMs is absent.
  const contractFrames = [
    { gap: -25, overlap: undefined, tag: 'legacy-overlap' },
    { gap: -1, overlap: undefined, tag: 'legacy-none' },
    { gap: 37, overlap: 0, tag: 'new-positive-gap' },
    { gap: -1, overlap: 25, tag: 'new-overlap' },
    { gap: -60000, overlap: 0, tag: 'legacy-floor' },
  ];
  for (const entry of contractFrames) {
    const capture = { phase: 'LIVE', active: true, framesProduced: 1, lastRebuildGapMs: entry.gap };
    if (entry.overlap !== undefined) capture.lastRebuildOverlapMs = entry.overlap;
    client.send({ ...base, final: false, at: base.at + 4000, uptimeMs: 7234, uplink: { capturedFrames: 1 }, capture });
    await waitUntil(() => reports.length === acceptedBeforeInvalid + 2 + contractFrames.indexOf(entry), 2000, `contract frame ${entry.tag}`);
    const got = reports.at(-1).capture;
    assert.equal(got.lastRebuildGapMs, entry.gap, `${entry.tag}: gap kept`);
    if (entry.overlap === undefined) assert.equal(Object.hasOwn(got, 'lastRebuildOverlapMs'), false, `${entry.tag}: new key stays optional`);
    else assert.equal(got.lastRebuildOverlapMs, entry.overlap, `${entry.tag}: overlap kept`);
  }
  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'no bad-frame error is ever sent for client-diagnostics');
  client.close();
  await gateway.dispose();
});

test('fix-bt-first-route: capture.micNotice / capture.routeFailReason accept stable ASCII (<=96) like lastRebuildReason; invalid values drop only themselves and missing keys stay absent', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  const baseCapture = { phase: 'LIVE', active: true, framesProduced: 50 };
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: 1000 + before,
      uplink: { capturedFrames: 50, sentOk: 50 },
      capture: { ...baseCapture, ...capture },
    });
    await waitUntil(() => reports.length === before + 1, 2000, `diagnostics frame forwarded: ${tag}`);
    return reports.at(-1).capture;
  };

  // Valid stable ASCII codes pass through unchanged alongside existing fields.
  const valid = await sendCapture({
    micNotice: 'bt-sco-route-failed',
    routeFailReason: 'sco-timeout-1',
    lastRebuildReason: 'route src=6/16000->src=7/16000',
    framesProduced: 51,
  }, 'valid');
  assert.equal(valid.micNotice, 'bt-sco-route-failed');
  assert.equal(valid.routeFailReason, 'sco-timeout-1');
  assert.equal(valid.lastRebuildReason, 'route src=6/16000->src=7/16000');
  assert.equal(valid.phase, 'LIVE');
  assert.equal(valid.framesProduced, 51);

  // Empty string means "none" and is valid; the 96-char boundary is inclusive.
  const empty = await sendCapture({ micNotice: '', routeFailReason: '' }, 'empty');
  assert.equal(empty.micNotice, '');
  assert.equal(empty.routeFailReason, '');
  const max = 'sco-error-1'.padEnd(96, 'x');
  assert.equal(max.length, 96);
  const boundary = await sendCapture({ micNotice: max, routeFailReason: max }, 'max-length');
  assert.equal(boundary.micNotice, max);
  assert.equal(boundary.routeFailReason, max);

  // Overlong (97) and non-ASCII values drop ONLY that field; valid neighbours
  // (including the other new field and the existing fields) still land.
  const overlong = await sendCapture({
    micNotice: 'a'.repeat(97),
    routeFailReason: 'sco-dropped-1',
    lastRebuildReason: '含中文',
    framesProduced: 77,
  }, 'overlong + non-ascii');
  assert.equal(Object.hasOwn(overlong, 'micNotice'), false, 'overlong micNotice only drops itself');
  assert.equal(Object.hasOwn(overlong, 'lastRebuildReason'), false, 'non-ASCII lastRebuildReason only drops itself');
  assert.equal(overlong.routeFailReason, 'sco-dropped-1', 'valid sibling field survives');
  assert.equal(overlong.phase, 'LIVE');
  assert.equal(overlong.framesProduced, 77);
  assert.equal(overlong.active, true);

  // Non-string values and control characters are rejected per field.
  const wrongTypes = await sendCapture({
    micNotice: 42,
    routeFailReason: 'sco-\u0007-bell',
    framesProduced: 88,
  }, 'non-string + control char');
  assert.equal(Object.hasOwn(wrongTypes, 'micNotice'), false);
  assert.equal(Object.hasOwn(wrongTypes, 'routeFailReason'), false);
  assert.equal(wrongTypes.phase, 'LIVE');
  assert.equal(wrongTypes.framesProduced, 88);
  assert.equal(wrongTypes.active, true);

  // Absent keys stay absent (optional; never filled with defaults).
  const missing = await sendCapture({}, 'missing');
  assert.equal(Object.hasOwn(missing, 'micNotice'), false);
  assert.equal(Object.hasOwn(missing, 'routeFailReason'), false);
  assert.equal(Object.hasOwn(missing, 'lastRebuildReason'), false);
  assert.equal(missing.phase, 'LIVE');
  assert.equal(missing.framesProduced, 50);

  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'invalid optional capture fields never produce a bad-frame error');
  client.close();
  await gateway.dispose();
});

test('fix-bt-first-attempt: capture.lastRouteFailure / capture.lastRouteFailureAt keep the per-call bluetooth failure history; invalid values drop only themselves', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  const baseCapture = { phase: 'LIVE', active: true, framesProduced: 60 };
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: 2000 + before,
      uplink: { capturedFrames: 60, sentOk: 60 },
      capture: { ...baseCapture, ...capture },
    });
    await waitUntil(() => reports.length === before + 1, 2000, `diagnostics frame forwarded: ${tag}`);
    return reports.at(-1).capture;
  };

  // The history survives a later successful ready (routeFailReason cleared).
  const kept = await sendCapture({
    lastRouteFailure: 'sco-timeout-1-of-3',
    lastRouteFailureAt: 1798024994584,
    routeFailReason: '',
    framesProduced: 61,
  }, 'history kept after ready');
  assert.equal(kept.lastRouteFailure, 'sco-timeout-1-of-3');
  assert.equal(kept.lastRouteFailureAt, 1798024994584);
  assert.equal(kept.routeFailReason, '');
  assert.equal(kept.framesProduced, 61);

  // "No failure in this call" is valid: empty string + 0.
  const none = await sendCapture({ lastRouteFailure: '', lastRouteFailureAt: 0 }, 'no failure');
  assert.equal(none.lastRouteFailure, '');
  assert.equal(none.lastRouteFailureAt, 0);

  // 96-char boundary is inclusive for the ASCII token.
  const max = 'sco-dropped-3-exhausted'.padEnd(96, 'x');
  assert.equal(max.length, 96);
  const boundary = await sendCapture({ lastRouteFailure: max }, 'max-length');
  assert.equal(boundary.lastRouteFailure, max);

  // Invalid values drop ONLY themselves; valid neighbours still land.
  const invalid = await sendCapture({
    lastRouteFailure: 'a'.repeat(97),
    lastRouteFailureAt: -1,
    micNotice: 'bt-sco-route-failed',
    framesProduced: 72,
  }, 'overlong + negative');
  assert.equal(Object.hasOwn(invalid, 'lastRouteFailure'), false, 'overlong lastRouteFailure only drops itself');
  assert.equal(Object.hasOwn(invalid, 'lastRouteFailureAt'), false, 'negative lastRouteFailureAt only drops itself');
  assert.equal(invalid.micNotice, 'bt-sco-route-failed', 'valid sibling field survives');
  assert.equal(invalid.phase, 'LIVE');
  assert.equal(invalid.framesProduced, 72);
  assert.equal(invalid.active, true);

  const wrongTypes = await sendCapture({
    lastRouteFailure: '含中文',
    lastRouteFailureAt: 1.5,
    framesProduced: 73,
  }, 'non-ascii + non-integer');
  assert.equal(Object.hasOwn(wrongTypes, 'lastRouteFailure'), false);
  assert.equal(Object.hasOwn(wrongTypes, 'lastRouteFailureAt'), false);
  assert.equal(wrongTypes.framesProduced, 73);

  const nonString = await sendCapture({ lastRouteFailure: 42, lastRouteFailureAt: '1798024994584' }, 'wrong types');
  assert.equal(Object.hasOwn(nonString, 'lastRouteFailure'), false);
  assert.equal(Object.hasOwn(nonString, 'lastRouteFailureAt'), false);

  // Absent keys stay absent (optional; older clients omit them).
  const missing = await sendCapture({}, 'missing');
  assert.equal(Object.hasOwn(missing, 'lastRouteFailure'), false);
  assert.equal(Object.hasOwn(missing, 'lastRouteFailureAt'), false);
  assert.equal(missing.framesProduced, 60);

  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'invalid optional capture fields never produce a bad-frame error');
  client.close();
  await gateway.dispose();
});

/* -------------------------------------------------------------------------- */
/* output-route diagnostics: capture whitelist + per-field validation         */
/* -------------------------------------------------------------------------- */

// Output-route diagnostics are pure diagnostics written by Android on every
// client-diagnostics capture group. They must pass through when valid and an
// invalid value must drop ONLY that field (never the frame, never a bad-frame).
const OUTPUT_ROUTE_ASCII_KEYS = ['appVersion', ...Array.from({ length: 16 }, (_, i) => `routeEv${i}`)];
const OUTPUT_ROUTE_NON_NEGATIVE_KEYS = [
  'sdkInt',
  'scoLastStateAt', 'scoConnectingAt', 'scoConnectedAt', 'scoDisconnectedAt', 'scoErrorAt',
  'scoConnectingCount', 'scoConnectedCount', 'scoDisconnectedCount', 'scoErrorCount',
  'scoLastState', 'routeEvCount',
  'playbackGateWaitedMs', 'playbackGateTimedOut',
  // fix-loud-volume: source PCM level evidence + stream volume switches.
  'playbackPcmPeakLast', 'playbackPcmRmsLast', 'playbackPcmClipPermilleLast',
  'playbackPcmPeakMax', 'playbackPcmClipPermilleMax',
  'playbackUsageSwitches',
  // fix-playback-review: usage/experiment/output-consistency evidence.
  'playbackExpectedUsage', 'playbackHeadsetExpectedUsage', 'playbackUsageBuiltMask',
  'playbackHeadsetExperiment', 'playbackHeadsetExperimentStatus',
  'playbackUsageOutputMismatchCount', 'playbackUsageOutputMismatchUsage',
  'outputRoutedRetained', 'audioModeRetained',
];
const OUTPUT_ROUTE_MINUS_ONE_KEYS = [
  'btCandidateAtAttach', 'speakerphoneOn', 'isBluetoothScoOn',
  'commDeviceType', 'outputRoutedDeviceType', 'outputRoutedDeviceId',
  // Stream volume indices: 0 is a real mute, so -1 can only mean "unknown".
  'playbackVoiceCallVolume', 'playbackVoiceCallVolumeMax',
  'playbackMusicVolume', 'playbackMusicVolumeMax',
  'playbackScoVolume', 'playbackScoVolumeMax',
];
// fix-playback-review: these 4 also accept -1 (-1 = no playback track / no
// mismatch yet) while carrying real non-negative values in valid frames. The
// three gain permille fields used to be non-negative-only; the Host lower
// bound is now -1 and the upper bound stays 1000.
const OUTPUT_ROUTE_OPTIONAL_MINUS_ONE_KEYS = [
  'playbackTrackGainPermille', 'playbackPcmGainPermille', 'playbackGainCapPermille',
  'playbackUsageOutputMismatchOutputType',
];
const OUTPUT_ROUTE_ALL_MINUS_ONE_KEYS = [...OUTPUT_ROUTE_MINUS_ONE_KEYS, ...OUTPUT_ROUTE_OPTIONAL_MINUS_ONE_KEYS];
const OUTPUT_ROUTE_ALL_NEW_KEYS = [
  'attachBranch', 'playbackGateReason',
  ...OUTPUT_ROUTE_ASCII_KEYS, ...OUTPUT_ROUTE_NON_NEGATIVE_KEYS, ...OUTPUT_ROUTE_ALL_MINUS_ONE_KEYS,
];
// `pending` = only a bluetooth candidate exists / SCO not ready; `connected` =
// a real SCO CONNECTED broadcast (or routed match) was seen. The former
// `bluetooth-ready` value is gone: it also fired when the SCO input merely
// appeared in the inventory, which is NOT a connected route.
const OUTPUT_ROUTE_ATTACH_BRANCHES = ['', 'pending', 'connected', 'builtin', 'other', 'none'];
const OUTPUT_ROUTE_PLAYBACK_GATE_REASONS = [
  '', 'bt-route-pending', 'bt-route-ready', 'bt-output-routed', 'bt-route-fallback', 'timeout',
  // Settle window after ready evidence, and "temporary non-bluetooth fallback
  // while the bluetooth key still has retry budget / a cooldown retry".
  'bt-route-settling', 'bt-retry-wait',
];
// Explicit inclusive upper bounds of the bounded capture counters (matches
// CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES in src/gateway/server.ts). The
// endpoint itself (1000 / 32768 / 1 / 2 / 3) is accepted; max + 1 drops ONLY
// that field. Covers the bounded fix-loud-volume fields (gain/cap/clip
// permille 1000 + PCM peak/rms 32768), playbackGateTimedOut 0..1, and the
// fix-playback-review usage/experiment/retained fields (usage 0..2, bitmask
// 0..3, experiment 0..1, status 0..3, retained 0..1). The six stream-volume
// indices are -1..unbounded; playbackUsageSwitches and
// playbackUsageOutputMismatchCount are non-negative counters with no upper
// bound; playbackUsageOutputMismatchOutputType is -1..unbounded.
const OUTPUT_ROUTE_MAX_BOUNDS = [
  ['playbackGateTimedOut', 1],
  ['playbackTrackGainPermille', 1000],
  ['playbackPcmGainPermille', 1000],
  ['playbackGainCapPermille', 1000],
  ['playbackPcmClipPermilleLast', 1000],
  ['playbackPcmClipPermilleMax', 1000],
  ['playbackPcmPeakLast', 32768],
  ['playbackPcmPeakMax', 32768],
  ['playbackPcmRmsLast', 32768],
  ['playbackExpectedUsage', 2],
  ['playbackHeadsetExpectedUsage', 2],
  ['playbackUsageBuiltMask', 3],
  ['playbackHeadsetExperiment', 1],
  ['playbackHeadsetExperimentStatus', 3],
  ['playbackUsageOutputMismatchUsage', 2],
  ['outputRoutedRetained', 1],
  ['audioModeRetained', 1],
];

// Same shape Android emits: at=<epochMs>|a=<action>|m=<modeBefore>/<modeAfter>|s=<spkBefore>/<spkAfter>|c=<commBefore>/<commAfter>|o=<outTypeBefore>/<outTypeAfter>
function outputRouteEvent(index) {
  return `at=${1798024994000 + index}|a=route-${index}|m=0/3|s=0/0|c=0/1|o=${index % 3}/2`;
}

function validOutputRouteCapture() {
  const capture = {
    phase: 'LIVE', active: true, framesProduced: 50,
    appVersion: '1.0.0',
    attachBranch: 'connected',
    playbackGateReason: 'bt-route-ready',
    playbackGateWaitedMs: 420,
    playbackGateTimedOut: 0,
    sdkInt: 35,
    btCandidateAtAttach: 1,
    speakerphoneOn: 0,
    isBluetoothScoOn: 1,
    commDeviceType: 2,
    outputRoutedDeviceType: 0,
    outputRoutedDeviceId: 42,
    scoLastState: 4,
    scoLastStateAt: 1798024994584,
    scoConnectingAt: 1798024994001,
    scoConnectedAt: 1798024994500,
    scoDisconnectedAt: 1798024993900,
    scoErrorAt: 0,
    scoConnectingCount: 2,
    scoConnectedCount: 1,
    scoDisconnectedCount: 3,
    scoErrorCount: 0,
    routeEvCount: 16,
    // fix-loud-volume: playback gain / stream volume / source PCM level.
    playbackTrackGainPermille: 495,
    playbackPcmGainPermille: 250,
    playbackGainCapPermille: 250,
    playbackVoiceCallVolume: 4,
    playbackVoiceCallVolumeMax: 6,
    playbackMusicVolume: 10,
    playbackMusicVolumeMax: 15,
    playbackScoVolume: -1,
    playbackScoVolumeMax: -1,
    playbackPcmPeakLast: 12345,
    playbackPcmRmsLast: 2345,
    playbackPcmClipPermilleLast: 0,
    playbackPcmPeakMax: 32767,
    playbackPcmClipPermilleMax: 3,
    playbackUsageSwitches: 2,
    // fix-playback-review: usage/experiment/output-consistency evidence.
    playbackExpectedUsage: 1,
    playbackHeadsetExpectedUsage: 1,
    playbackUsageBuiltMask: 3,
    playbackHeadsetExperiment: 0,
    playbackHeadsetExperimentStatus: 0,
    playbackUsageOutputMismatchCount: 0,
    playbackUsageOutputMismatchUsage: 0,
    playbackUsageOutputMismatchOutputType: -1,
    outputRoutedRetained: 0,
    audioModeRetained: 0,
  };
  for (let i = 0; i < 16; i += 1) capture[`routeEv${i}`] = outputRouteEvent(i);
  return capture;
}

test('output-route diagnostics: valid capture fields pass through unchanged (appVersion/attachBranch, routeEv0..15 ring with empty slots, -1 sentinels, zeros, bounds)', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  let uptime = 1000;
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: uptime++,
      uplink: { capturedFrames: 50, sentOk: 50 },
      capture,
    });
    await waitUntil(() => reports.length === before + 1, 2000, `diagnostics frame forwarded: ${tag}`);
    return reports.at(-1).capture;
  };

  // Full 16-slot ring, old -> new, with upper bounds of the bounded counters.
  const full = validOutputRouteCapture();
  const gotFull = await sendCapture(full, 'full valid output-route diagnostics');
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
    assert.equal(gotFull[key], full[key], `valid field passes through unchanged: ${key}`);
  }
  for (let i = 0; i < 16; i += 1) {
    assert.equal(gotFull[`routeEv${i}`], outputRouteEvent(i), `routeEv${i} keeps its old->new ring position`);
  }
  assert.equal(gotFull.routeEvCount, 16);
  assert.equal(gotFull.scoLastState, 4);
  assert.equal(gotFull.phase, 'LIVE');
  assert.equal(gotFull.active, true);
  assert.equal(gotFull.framesProduced, 50);

  // Partially filled ring: 3 used slots old -> new, unused slots are "" (valid).
  // attachBranch "pending" is valid; every minus-one key keeps -1; every
  // non-negative counter/timestamp keeps an explicit 0 (never defaulted away).
  const partial = {
    phase: 'LIVE', active: true, framesProduced: 51,
    appVersion: '1.2.3-rc1',
    attachBranch: 'pending',
    sdkInt: 0,
    btCandidateAtAttach: -1,
    speakerphoneOn: -1,
    isBluetoothScoOn: -1,
    commDeviceType: -1,
    outputRoutedDeviceType: -1,
    outputRoutedDeviceId: -1,
    playbackVoiceCallVolume: -1,
    playbackVoiceCallVolumeMax: -1,
    playbackMusicVolume: -1,
    playbackMusicVolumeMax: -1,
    playbackScoVolume: -1,
    playbackScoVolumeMax: -1,
    playbackTrackGainPermille: 0,
    playbackPcmGainPermille: 0,
    playbackGainCapPermille: 250,
    playbackPcmPeakLast: 0,
    playbackPcmRmsLast: 0,
    playbackPcmClipPermilleLast: 0,
    playbackPcmPeakMax: 0,
    playbackPcmClipPermilleMax: 0,
    playbackUsageSwitches: 0,
    playbackExpectedUsage: 0,
    playbackHeadsetExpectedUsage: 0,
    playbackUsageBuiltMask: 0,
    playbackHeadsetExperiment: 0,
    playbackHeadsetExperimentStatus: 0,
    playbackUsageOutputMismatchCount: 0,
    playbackUsageOutputMismatchUsage: 0,
    playbackUsageOutputMismatchOutputType: -1,
    outputRoutedRetained: 0,
    audioModeRetained: 0,
    scoLastState: 0,
    scoLastStateAt: 0, scoConnectingAt: 0, scoConnectedAt: 0, scoDisconnectedAt: 0, scoErrorAt: 0,
    scoConnectingCount: 0, scoConnectedCount: 0, scoDisconnectedCount: 0, scoErrorCount: 0,
    routeEvCount: 3,
  };
  for (let i = 0; i < 16; i += 1) partial[`routeEv${i}`] = i < 3 ? outputRouteEvent(i) : '';
  const gotPartial = await sendCapture(partial, 'partial ring + -1 sentinels + zeros');
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
    assert.equal(gotPartial[key], partial[key], `partial ring/sentinel/zero passes through: ${key}`);
  }
  assert.equal(gotPartial.routeEv0, outputRouteEvent(0));
  assert.equal(gotPartial.routeEv1, outputRouteEvent(1));
  assert.equal(gotPartial.routeEv2, outputRouteEvent(2));
  for (let i = 3; i < 16; i += 1) {
    assert.equal(gotPartial[`routeEv${i}`], '', `unused slot routeEv${i} keeps empty string`);
  }
  for (const key of OUTPUT_ROUTE_MINUS_ONE_KEYS) assert.equal(gotPartial[key], -1, `${key} keeps -1 sentinel`);
  assert.equal(gotPartial.playbackUsageOutputMismatchOutputType, -1, 'no mismatch yet is reported as -1 and kept');
  // The gain permille fields accept real 0/non-zero values as well as -1.
  assert.equal(gotPartial.playbackTrackGainPermille, 0, 'track gain 0 is kept (valid frame)');
  assert.equal(gotPartial.playbackPcmGainPermille, 0, 'PCM gain 0 is kept (valid frame; -1 is reserved for no track)');
  assert.equal(gotPartial.playbackGainCapPermille, 250, 'gain cap 250 is kept');
  assert.equal(gotPartial.scoErrorAt, 0, '0 means never and is kept');
  assert.equal(gotPartial.scoErrorCount, 0);
  assert.equal(gotPartial.sdkInt, 0);

  // Every attachBranch enum value (including "" = unknown) is accepted.
  for (const branch of OUTPUT_ROUTE_ATTACH_BRANCHES) {
    const capture = validOutputRouteCapture();
    capture.attachBranch = branch;
    const got = await sendCapture(capture, `attachBranch=${JSON.stringify(branch)}`);
    assert.equal(got.attachBranch, branch, `attachBranch enum accepted: ${JSON.stringify(branch)}`);
    assert.equal(got.appVersion, '1.0.0', 'appVersion survives each attachBranch value');
  }

  // Boundary values of the bounded counters/flags are inclusive and accepted.
  for (const [key, values] of [
    ['scoLastState', [0, 1, 2, 3, 4]],
    ['routeEvCount', [0, 16]],
    ['btCandidateAtAttach', [-1, 0, 1]],
    ['speakerphoneOn', [-1, 0, 1]],
    ['isBluetoothScoOn', [-1, 0, 1]],
  ]) {
    for (const value of values) {
      const capture = validOutputRouteCapture();
      capture[key] = value;
      const got = await sendCapture(capture, `${key}=${value}`);
      assert.equal(got[key], value, `${key}=${value} is accepted`);
      assert.equal(got.appVersion, '1.0.0');
      assert.equal(got.routeEv15, capture.routeEv15);
    }
  }

  // Inclusive upper endpoints of the newer bounded capture counters: 1000 for
  // the gain/cap/clip permille fields, 32768 for PCM peak/rms, 1 for
  // playbackGateTimedOut, 2 for the usage enums, 3 for the bitmask/status
  // fields and 0/1 for the experiment/retained flags. The endpoint itself
  // lands and the whole frame survives alongside it.
  for (const [key, max] of OUTPUT_ROUTE_MAX_BOUNDS) {
    const capture = validOutputRouteCapture();
    capture[key] = max;
    const got = await sendCapture(capture, `${key}=${max} (inclusive upper endpoint)`);
    assert.equal(got[key], max, `${key}=${max} is accepted (upper bound is inclusive)`);
    assert.equal(got.appVersion, '1.0.0', `appVersion survives ${key}=${max}`);
    assert.equal(got.routeEv15, capture.routeEv15, `routeEv15 survives ${key}=${max}`);
    assert.equal(got.framesProduced, capture.framesProduced, `framesProduced survives ${key}=${max}`);
    assert.equal(got.scoLastState, capture.scoLastState, `scoLastState survives ${key}=${max}`);
  }

  // fix-playback-review: -1 is a valid "no playback track / no mismatch yet"
  // sentinel for the three gain permille fields and the mismatch output type;
  // it lands unchanged while the rest of the frame survives.
  for (const key of OUTPUT_ROUTE_OPTIONAL_MINUS_ONE_KEYS) {
    const capture = validOutputRouteCapture();
    capture[key] = -1;
    const got = await sendCapture(capture, `${key}=-1 (no track / no mismatch yet)`);
    assert.equal(got[key], -1, `${key}=-1 is accepted as the no-track/no-mismatch sentinel`);
    assert.equal(got.appVersion, '1.0.0', `appVersion survives ${key}=-1`);
    assert.equal(got.routeEv15, capture.routeEv15, `routeEv15 survives ${key}=-1`);
    assert.equal(got.framesProduced, capture.framesProduced, `framesProduced survives ${key}=-1`);
  }

  // >= -1 but unbounded-above fields keep large safe integers; -1 is accepted.
  for (const key of [
    'commDeviceType', 'outputRoutedDeviceType', 'outputRoutedDeviceId',
    // fix-loud-volume stream volume index/max pairs: -1 = unknown/read failure,
    // 0 = a real mute; no upper bound beyond a safe integer.
    'playbackVoiceCallVolume', 'playbackVoiceCallVolumeMax',
    'playbackMusicVolume', 'playbackMusicVolumeMax',
    'playbackScoVolume', 'playbackScoVolumeMax',
    // fix-playback-review: AudioDeviceInfo.TYPE_* of the last mismatch,
    // -1 = none yet; no upper bound beyond a safe integer.
    'playbackUsageOutputMismatchOutputType',
  ]) {
    for (const value of [-1, 0, 2147483647, Number.MAX_SAFE_INTEGER]) {
      const capture = validOutputRouteCapture();
      capture[key] = value;
      const got = await sendCapture(capture, `${key}=${value}`);
      assert.equal(got[key], value, `${key}=${value} is accepted`);
    }
  }
  // Large safe integers are also accepted by the unbounded non-negative counters.
  for (const key of ['sdkInt', 'scoLastStateAt', 'scoErrorCount', 'playbackUsageSwitches', 'playbackUsageOutputMismatchCount']) {
    const capture = validOutputRouteCapture();
    capture[key] = Number.MAX_SAFE_INTEGER;
    const got = await sendCapture(capture, `${key}=MAX_SAFE_INTEGER`);
    assert.equal(got[key], Number.MAX_SAFE_INTEGER, `${key}=MAX_SAFE_INTEGER is accepted`);
  }

  // 96-char boundary is inclusive for appVersion and the ring slots.
  const max = 'x'.repeat(96);
  assert.equal(max.length, 96);
  const boundaryCapture = validOutputRouteCapture();
  boundaryCapture.appVersion = max;
  boundaryCapture.routeEv0 = max;
  boundaryCapture.routeEv15 = max;
  const gotBoundary = await sendCapture(boundaryCapture, '96-char ASCII boundary');
  assert.equal(gotBoundary.appVersion, max);
  assert.equal(gotBoundary.routeEv0, max);
  assert.equal(gotBoundary.routeEv15, max);

  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'valid output-route diagnostics never produce an error frame');
  client.close();
  await gateway.dispose();
});

test('output-route diagnostics: invalid ASCII/enum capture fields drop only themselves; the frame and every valid sibling still land (no error frame)', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  let uptime = 3000;
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: uptime++,
      uplink: { capturedFrames: 50, sentOk: 50 },
      capture,
    });
    await waitUntil(() => reports.length === before + 1, 2000, `diagnostics frame still forwarded: ${tag}`);
    return reports.at(-1).capture;
  };
  const assertOtherNewKeysSurvive = (got, capture, omitted, label) => {
    for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
      if (key === omitted) continue;
      assert.equal(got[key], capture[key], `${label}: valid sibling ${key} still lands`);
    }
  };

  // Bad ASCII categories: overlong 97, non-ASCII, control chars (BEL/LF/DEL),
  // and non-strings (number, boolean, null, array, object).
  const badStringValues = [
    'a'.repeat(97),
    '含中文',
    'ok\u0007bell',
    'line\nbreak',
    'del\u007f',
    42,
    true,
    null,
    ['a'],
    { value: 'a' },
  ];
  // Every new ASCII field (appVersion + routeEv0..15): an invalid value drops
  // ONLY that field; every other ASCII/int/flag/enum field of the same frame
  // and the pre-existing capture fields still land.
  for (let i = 0; i < OUTPUT_ROUTE_ASCII_KEYS.length; i += 1) {
    const key = OUTPUT_ROUTE_ASCII_KEYS[i];
    const bad = badStringValues[i % badStringValues.length];
    const capture = validOutputRouteCapture();
    capture.framesProduced = 60 + i;
    capture[key] = bad;
    const got = await sendCapture(capture, `invalid ASCII ${key}`);
    assert.equal(Object.hasOwn(got, key), false, `invalid ${key} (${JSON.stringify(bad)}) drops only itself`);
    assertOtherNewKeysSurvive(got, capture, key, `invalid ${key}`);
    assert.equal(got.phase, 'LIVE');
    assert.equal(got.active, true);
    assert.equal(got.framesProduced, 60 + i);
  }
  // Representative fields against every bad category: a bad string in one ring
  // slot never takes its neighbouring slots or appVersion with it.
  for (let i = 0; i < badStringValues.length; i += 1) {
    const bad = badStringValues[i];
    const capture = validOutputRouteCapture();
    capture.appVersion = bad;
    capture.routeEv7 = bad;
    const got = await sendCapture(capture, `bad ASCII category #${i}`);
    assert.equal(Object.hasOwn(got, 'appVersion'), false, `bad appVersion drops only itself (#${i})`);
    assert.equal(Object.hasOwn(got, 'routeEv7'), false, `bad routeEv7 drops only itself (#${i})`);
    assert.equal(got.routeEv6, capture.routeEv6, 'previous ring slot survives invalid routeEv7');
    assert.equal(got.routeEv8, capture.routeEv8, 'next ring slot survives invalid routeEv7');
    assert.equal(got.routeEv15, capture.routeEv15, 'last ring slot survives invalid neighbours');
    assert.equal(got.attachBranch, capture.attachBranch);
    assert.equal(got.scoLastState, capture.scoLastState);
    assert.equal(got.phase, 'LIVE');
  }

  // attachBranch: only the fixed enum ("" = unknown) is accepted. Other ASCII
  // strings (wrong case, underscore, whitespace, overlong, non-ASCII, control
  // chars) and non-strings drop only attachBranch; siblings still land.
  const badBranches = [
    'unknown', 'BLUETOOTH-READY', 'bluetooth_ready', 'bluetoothready', ' pending', 'pending ',
    'builtin\n', 'a'.repeat(97), '分支', 'pending\u0000', 'null',
    1, 0, true, null, ['pending'], { branch: 'pending' },
  ];
  for (let i = 0; i < badBranches.length; i += 1) {
    const bad = badBranches[i];
    const capture = validOutputRouteCapture();
    capture.appVersion = '9.9.9';
    capture.attachBranch = bad;
    const got = await sendCapture(capture, `invalid attachBranch #${i}`);
    assert.equal(Object.hasOwn(got, 'attachBranch'), false, `invalid attachBranch (${JSON.stringify(bad)}) drops only itself`);
    assertOtherNewKeysSurvive(got, capture, 'attachBranch', `invalid attachBranch #${i}`);
    assert.equal(got.appVersion, '9.9.9', 'appVersion survives invalid attachBranch');
    assert.equal(got.phase, 'LIVE');
    assert.equal(got.framesProduced, 50);
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'invalid output-route ASCII/enum fields never produce an error frame');
  client.close();
  await gateway.dispose();
});

test('output-route diagnostics: invalid/out-of-range numeric capture fields drop only themselves; whole frame survives with no error frame', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  let uptime = 5000;
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: uptime++,
      uplink: { capturedFrames: 50, sentOk: 50 },
      capture,
    });
    await waitUntil(() => reports.length === before + 1, 2000, `numeric diagnostics frame still forwarded: ${tag}`);
    return reports.at(-1).capture;
  };
  const assertOtherNewKeysSurvive = (got, capture, omitted, label) => {
    for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
      if (key === omitted) continue;
      assert.equal(got[key], capture[key], `${label}: valid sibling ${key} still lands`);
    }
  };
  const nonNegBad = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5', true, null, [5], { value: 5 }];
  const minusOneBad = [-2, 1.5, Number.MAX_SAFE_INTEGER + 1, '5', true, null, [5], { value: 5 }];

  // Every non-negative field: negative, float, unsafe integer, string, bool,
  // null, array/object are each rejected per field; valid neighbours survive.
  for (let i = 0; i < OUTPUT_ROUTE_NON_NEGATIVE_KEYS.length; i += 1) {
    const key = OUTPUT_ROUTE_NON_NEGATIVE_KEYS[i];
    for (let j = 0; j < nonNegBad.length; j += 1) {
      // Rotate the bad value so each field sees several categories; every
      // category is exercised on every field via the combined frames below.
      const bad = nonNegBad[(i + j) % nonNegBad.length];
      const capture = validOutputRouteCapture();
      capture.framesProduced = 70 + j;
      capture[key] = bad;
      const got = await sendCapture(capture, `invalid non-negative ${key}=${JSON.stringify(bad)}`);
      assert.equal(Object.hasOwn(got, key), false, `invalid ${key} (${JSON.stringify(bad)}) drops only itself`);
      assertOtherNewKeysSurvive(got, capture, key, `invalid ${key}`);
      assert.equal(got.phase, 'LIVE');
      assert.equal(got.active, true);
      assert.equal(got.framesProduced, 70 + j);
    }
  }
  // Explicit upper bounds: scoLastState 0..4, routeEvCount 0..16. A value just
  // above the bound only drops that field.
  for (const [key, values] of [
    ['scoLastState', [5, 9, 100]],
    ['routeEvCount', [17, 99, 1000]],
  ]) {
    for (const bad of values) {
      const capture = validOutputRouteCapture();
      capture[key] = bad;
      const got = await sendCapture(capture, `over upper bound ${key}=${bad}`);
      assert.equal(Object.hasOwn(got, key), false, `out-of-range ${key}=${bad} drops only itself`);
      assertOtherNewKeysSurvive(got, capture, key, `out-of-range ${key}=${bad}`);
      assert.equal(got.routeEv0, outputRouteEvent(0), 'routeEv slots survive an out-of-range counter');
      assert.equal(got.phase, 'LIVE');
    }
  }
  // Explicit upper bounds of the newer bounded fields: just above the bound
  // (permille 1001, PCM peak/rms 32769, playbackGateTimedOut 2, usage enum 3,
  // bitmask/status 4, experiment/retained 2) and larger values drop ONLY that
  // field; the whole frame and every valid sibling land.
  for (const [key, max] of OUTPUT_ROUTE_MAX_BOUNDS) {
    for (const bad of [max + 1, max + 1000, Number.MAX_SAFE_INTEGER]) {
      const capture = validOutputRouteCapture();
      capture.framesProduced = 110;
      capture[key] = bad;
      const got = await sendCapture(capture, `over upper bound ${key}=${bad}`);
      assert.equal(Object.hasOwn(got, key), false, `out-of-range ${key}=${bad} drops only itself`);
      assertOtherNewKeysSurvive(got, capture, key, `out-of-range ${key}=${bad}`);
      assert.equal(got.phase, 'LIVE', `frame survives out-of-range ${key}=${bad}`);
      assert.equal(got.active, true, `legacy active survives out-of-range ${key}=${bad}`);
      assert.equal(got.framesProduced, 110, `sibling framesProduced survives out-of-range ${key}=${bad}`);
      assert.equal(got.routeEv0, outputRouteEvent(0), `routeEv0 survives out-of-range ${key}=${bad}`);
    }
  }
  // Minus-one fields (including the three gain permille fields and the
  // mismatch output type, which may legitimately be -1): below -1 (e.g. -2),
  // float, unsafe integer and non-numbers drop only themselves while valid
  // siblings (including -1 sentinels) land.
  for (let i = 0; i < OUTPUT_ROUTE_ALL_MINUS_ONE_KEYS.length; i += 1) {
    const key = OUTPUT_ROUTE_ALL_MINUS_ONE_KEYS[i];
    for (let j = 0; j < minusOneBad.length; j += 1) {
      const bad = minusOneBad[(i + j) % minusOneBad.length];
      const capture = validOutputRouteCapture();
      capture.framesProduced = 80 + j;
      capture[key] = bad;
      const got = await sendCapture(capture, `invalid minus-one ${key}=${JSON.stringify(bad)}`);
      assert.equal(Object.hasOwn(got, key), false, `invalid ${key} (${JSON.stringify(bad)}) drops only itself`);
      assertOtherNewKeysSurvive(got, capture, key, `invalid ${key}`);
      assert.equal(got.phase, 'LIVE');
      assert.equal(got.framesProduced, 80 + j);
    }
  }
  // -1..1 flags have an explicit upper bound: 2 / 5 / huge only drop the flag.
  for (const key of ['btCandidateAtAttach', 'speakerphoneOn', 'isBluetoothScoOn']) {
    for (const bad of [2, 5, 100, Number.MAX_SAFE_INTEGER]) {
      const capture = validOutputRouteCapture();
      capture[key] = bad;
      const got = await sendCapture(capture, `over upper bound ${key}=${bad}`);
      assert.equal(Object.hasOwn(got, key), false, `out-of-range ${key}=${bad} drops only itself`);
      assertOtherNewKeysSurvive(got, capture, key, `out-of-range ${key}=${bad}`);
      assert.equal(got.phase, 'LIVE');
    }
  }

  // A single frame mixing invalid and valid fields in the same group: only the
  // invalid ones vanish; the valid new fields and legacy fields still land.
  const mixed = validOutputRouteCapture();
  mixed.framesProduced = 91;
  mixed.sdkInt = -1;
  mixed.appVersion = 'a'.repeat(97);
  mixed.scoLastState = 9;
  mixed.scoLastStateAt = 1.5;
  mixed.routeEvCount = 99;
  mixed.routeEv3 = 'bad\u0007slot';
  mixed.attachBranch = 'bogus';
  mixed.speakerphoneOn = 5;
  mixed.btCandidateAtAttach = -2;
  mixed.commDeviceType = '2';
  mixed.outputRoutedDeviceId = Number.MAX_SAFE_INTEGER + 1;
  // fix-playback-review: new bounded/flag fields at max+1 drop per-field while
  // valid -1/0/1 siblings of the same family still land.
  mixed.playbackExpectedUsage = 3;
  mixed.playbackUsageBuiltMask = 4;
  mixed.playbackTrackGainPermille = 1001;
  mixed.playbackPcmRmsLast = 32769;
  mixed.audioModeRetained = 2;
  mixed.playbackUsageOutputMismatchOutputType = -1;
  mixed.outputRoutedRetained = 1;
  mixed.playbackHeadsetExperiment = 0;
  mixed.scoErrorAt = 0;
  mixed.scoConnectedCount = Number.MAX_SAFE_INTEGER;
  mixed.routeEv15 = '';
  const gotMixed = await sendCapture(mixed, 'mixed invalid/valid fields in one frame');
  for (const invalidKey of [
    'sdkInt', 'appVersion', 'scoLastState', 'scoLastStateAt', 'routeEvCount', 'routeEv3', 'attachBranch', 'speakerphoneOn',
    'btCandidateAtAttach', 'commDeviceType', 'outputRoutedDeviceId',
    'playbackExpectedUsage', 'playbackUsageBuiltMask', 'playbackTrackGainPermille', 'playbackPcmRmsLast', 'audioModeRetained',
  ]) {
    assert.equal(Object.hasOwn(gotMixed, invalidKey), false, `mixed frame: invalid ${invalidKey} is dropped`);
  }
  for (const validKey of [
    'scoErrorAt', 'scoConnectedCount', 'routeEv15', 'isBluetoothScoOn', 'outputRoutedDeviceType', 'routeEv2', 'routeEv4',
    'playbackUsageOutputMismatchOutputType', 'outputRoutedRetained', 'playbackHeadsetExperiment',
  ]) {
    assert.equal(gotMixed[validKey], mixed[validKey], `mixed frame: valid ${validKey} still lands`);
  }
  assert.equal(gotMixed.playbackUsageOutputMismatchOutputType, -1);
  assert.equal(gotMixed.outputRoutedRetained, 1);
  assert.equal(gotMixed.scoErrorAt, 0);
  assert.equal(gotMixed.routeEv15, '');
  assert.equal(gotMixed.phase, 'LIVE');
  assert.equal(gotMixed.active, true);
  assert.equal(gotMixed.framesProduced, 91);

  // A frame where EVERY output-route field is invalid is still forwarded with
  // its legacy capture fields intact (never bad-frame, never whole-frame drop).
  const allBad = validOutputRouteCapture();
  allBad.framesProduced = 92;
  for (const key of OUTPUT_ROUTE_ASCII_KEYS) allBad[key] = 123;
  allBad.attachBranch = 'nope';
  allBad.playbackGateReason = 'nope';
  for (const key of OUTPUT_ROUTE_NON_NEGATIVE_KEYS) allBad[key] = -1;
  for (const key of OUTPUT_ROUTE_ALL_MINUS_ONE_KEYS) allBad[key] = -2;
  const gotAllBad = await sendCapture(allBad, 'every output-route field invalid');
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) assert.equal(Object.hasOwn(gotAllBad, key), false, `all-invalid frame: ${key} is dropped`);
  assert.equal(gotAllBad.phase, 'LIVE');
  assert.equal(gotAllBad.active, true);
  assert.equal(gotAllBad.framesProduced, 92);

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'invalid output-route numeric fields never produce an error frame');
  client.close();
  await gateway.dispose();
});

test('output-route diagnostics: missing capture keys stay absent (no default backfill); unknown keys are dropped silently; legacy capture fields still work', async () => {
  const fake = createFakeHost();
  const reports = [];
  fake.host.reportClientDiagnostics = (report) => reports.push(report);
  const { gateway, port } = await makeGateway({ fake });
  const client = await openAuthed(port);
  const errorsBefore = client.all.filter((frame) => frame.type === 'error').length;
  let uptime = 7000;
  const sendCapture = async (capture, tag) => {
    const before = reports.length;
    client.send({
      type: 'client-diagnostics',
      schema: 'moss-concertante/client-diagnostics/v1',
      v: 1,
      final: false,
      at: Date.now(),
      uptimeMs: uptime++,
      uplink: { capturedFrames: 50, sentOk: 50 },
      capture,
    });
    await waitUntil(() => reports.length === before + 1, 2000, `diagnostics frame forwarded: ${tag}`);
    return reports.at(-1).capture;
  };

  // A frame with no output-route keys at all: every one stays absent, nothing
  // is filled with defaults (0 / -1 / "" would all be fabrications).
  const legacyCapture = { phase: 'LIVE', active: true, framesProduced: 70, readDtMaxMs: 12, overrunCount: 1, micNotice: 'bt-sco-route-failed' };
  const gotLegacy = await sendCapture(legacyCapture, 'legacy capture without output-route keys');
  assert.deepEqual(Object.keys(gotLegacy).sort(), Object.keys(legacyCapture).sort(), 'no output-route key is backfilled when absent');
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
    assert.equal(Object.hasOwn(gotLegacy, key), false, `missing ${key} stays absent`);
  }
  assert.equal(gotLegacy.phase, 'LIVE');
  assert.equal(gotLegacy.framesProduced, 70);
  assert.equal(gotLegacy.readDtMaxMs, 12);
  assert.equal(gotLegacy.overrunCount, 1);
  assert.equal(gotLegacy.micNotice, 'bt-sco-route-failed');

  // Some output-route keys present, others absent: only the absent ones stay
  // absent; every present valid one lands; no default is invented for the rest.
  const partial = validOutputRouteCapture();
  const omitted = ['appVersion', 'attachBranch', 'sdkInt', 'speakerphoneOn', 'scoLastState', 'scoErrorAt', 'routeEvCount', 'routeEv0', 'routeEv15', 'outputRoutedDeviceId'];
  for (const key of omitted) delete partial[key];
  partial.framesProduced = 71;
  const gotPartial = await sendCapture(partial, 'partially missing output-route keys');
  for (const key of omitted) {
    assert.equal(Object.hasOwn(gotPartial, key), false, `absent ${key} is never backfilled`);
  }
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
    if (omitted.includes(key)) continue;
    assert.equal(gotPartial[key], partial[key], `present valid ${key} lands alongside absent keys`);
  }
  assert.equal(gotPartial.framesProduced, 71);

  // Unknown output-route-looking neighbours are dropped silently (no error),
  // while the known fields of the same frame still land.
  const withUnknown = validOutputRouteCapture();
  withUnknown.routeEv16 = 'at=1|a=out-of-ring';
  withUnknown.appVersionExtra = '1.0.0';
  withUnknown.outputDiagExtra = 7;
  withUnknown.framesProduced = 72;
  const gotUnknown = await sendCapture(withUnknown, 'unknown neighbour keys');
  for (const key of OUTPUT_ROUTE_ALL_NEW_KEYS) {
    assert.equal(gotUnknown[key], withUnknown[key], `known ${key} lands next to unknown keys`);
  }
  for (const key of ['routeEv16', 'appVersionExtra', 'outputDiagExtra']) {
    assert.equal(Object.hasOwn(gotUnknown, key), false, `unknown ${key} is dropped silently`);
  }
  assert.equal(gotUnknown.framesProduced, 72);

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.all.filter((frame) => frame.type === 'error').length, errorsBefore, 'absent/unknown output-route keys never produce an error frame');
  client.close();
  await gateway.dispose();
});

/* -------------------------------------------------------------------------- */
/* dispose / start failure                                                    */
/* -------------------------------------------------------------------------- */

test('dispose：WS 以 1001 关闭、host 订阅全部解除、HTTP listener 关闭、定时器清理，可重复调用', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await makeGateway({
    fake,
    gateway: { tokenRecheckIntervalMs: 25 },
  });
  const client = await openAuthed(port);
  assert.equal(fake.listenerCount(), 6);

  // Leave an idle keep-alive HTTP connection open as well.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let keepAliveSocket = null;
  await new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: '/state',
      agent,
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    }, (res) => {
      keepAliveSocket = res.socket;
      res.resume();
      res.on('end', resolve);
      res.on('error', reject);
    });
    req.on('error', reject);
  });
  assert.ok(keepAliveSocket);
  assert.equal(keepAliveSocket.destroyed, false);

  const startedAt = Date.now();
  await gateway.dispose();
  assert.ok(Date.now() - startedAt < 2000, 'dispose should not wait for WS close timeout');

  const closed = await client.waitClose(2000);
  assert.equal(closed.code, 1001);
  assert.equal(gateway.getStats().connections, 0);
  assert.equal(gateway.getStats().listeners, 0);
  assert.deepEqual(gateway.addresses, []);
  assert.equal(gateway.listening, false);
  assert.equal(fake.listenerCount(), 0);
  assert.equal(keepAliveSocket.destroyed, true);

  // Listeners are really gone.
  await assert.rejects(httpRequest(port, 'GET', '/state', { token: TOKEN_A }));
  await assert.rejects(connectWs(wsUrl(port), { headers: { Authorization: `Bearer ${TOKEN_A}` } }));

  // Host events after dispose are no-ops and never throw.
  fake.emitAudio({ data: Buffer.from([1, 2]), sampleRate: 24000, chunkId: 'x', runId: 'x', turnId: 'x', last: false });
  fake.emitState('idle');
  fake.emitTranscript({ role: 'user', text: 'x', at: 1 });
  fake.emitResolved('late');
  await delay(60); // several would-be recheck ticks
  assert.equal(client.closed.code, 1001);

  // Idempotent + unusable after dispose.
  await gateway.dispose();
  await assert.rejects(gateway.start(), /disposed/);
  agent.destroy();
});

test('dispose：对不响应 close 握手的慢客户端在宽限期后强制断开；未 start 时也可安全 dispose', async () => {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    disposeGraceMs: 30,
  });
  activeGateways.push(gateway);
  await gateway.start();
  const client = await openAuthed(gateway.port);
  client.ws._socket.pause(); // will not read/answer the close frame
  await delay(20);
  const startedAt = Date.now();
  await gateway.dispose();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `dispose took ${elapsed}ms`);
  assert.equal(gateway.getStats().connections, 0);
  assert.equal(gateway.getStats().listeners, 0);
  assert.equal(fake.listenerCount(), 0);
  client.ws._socket.resume();
  await waitUntil(() => client.closed !== null, 2000, 'slow client eventually closed');
  client.terminate();

  // Never-started gateway: dispose is safe, start afterwards rejects.
  const freshFake = createFakeHost();
  const neverStarted = new RemoteGateway({ port: 0, host: freshFake.host, tokens: createTokens().port });
  assert.equal(neverStarted.listening, false);
  await neverStarted.dispose();
  await neverStarted.dispose();
  await assert.rejects(neverStarted.start(), /disposed/);
  assert.equal(freshFake.listenerCount(), 0);
});

test('start 失败时清理已建资源（回环端口被占用）；Tailscale 地址无法绑定时降级为仅回环（保留桌面音频）', async () => {
  // 1) Busy loopback port.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  const fake1 = createFakeHost();
  const gateway1 = new RemoteGateway({ port: busyPort, host: fake1.host, tokens: createTokens().port });
  activeGateways.push(gateway1);
  await assert.rejects(gateway1.start(), (error) => error.code === 'EADDRINUSE');
  await waitUntil(() => gateway1.addresses.length === 0 && fake1.listenerCount() === 0, 2000, 'busy-port cleanup');
  assert.equal(gateway1.listening, false);
  await gateway1.dispose();
  await new Promise((resolve) => blocker.close(resolve));

  // 2) Loopback binds, but the explicit Tailscale address cannot (not assigned
  // to this host): M2 degrade to loopback-only instead of failing the gateway.
  const fake2 = createFakeHost();
  const warnings = [];
  const gateway2 = new RemoteGateway({
    port: 0,
    host: fake2.host,
    tokens: createTokens().port,
    tailscaleEnabled: true,
    // Valid Tailscale-range address (100.127.255.254) that is not assigned to this host.
    tailscaleAddress: '100.127.255.254',
    logger: { warn: (message, meta) => warnings.push({ message, meta }) },
  });
  activeGateways.push(gateway2);
  const addresses = await gateway2.start();
  assert.equal(gateway2.listening, true, 'loopback listener survives a failed Tailscale bind');
  assert.equal(gateway2.tailscaleActive, false);
  assert.deepEqual(addresses.map((entry) => entry.address), ['127.0.0.1']);
  assert.equal(gateway2.getStats().listeners, 1);
  assert.ok(fake2.listenerCount() > 0, 'host subscriptions stay attached for desktop local audio');
  assert.ok(
    warnings.some((entry) => /tailscale listener bind failed/i.test(entry.message) && /tailscaleEnabled: false/i.test(entry.message)),
    'a warning records the loopback-only degradation',
  );
  // Loopback HTTP + WS + snapshot still work after the degraded start.
  const state = await httpRequest(gateway2.port, 'GET', '/state', { token: TOKEN_A });
  assert.equal(state.status, 200);
  assert.equal(state.json.state, 'idle');
  const client = await openAuthed(gateway2.port);
  assert.ok(client.all.some((frame) => frame.type === 'state' && frame.state === 'idle'), 'WS snapshot still arrives');
  client.close();
  await client.waitClose();
  await gateway2.dispose();
  await waitUntil(() => gateway2.addresses.length === 0 && fake2.listenerCount() === 0, 2000, 'tailscale-degraded cleanup');
  assert.equal(gateway2.listening, false);
});

/* -------------------------------------------------------------------------- */
/* Logging hygiene                                                            */
/* -------------------------------------------------------------------------- */

test('logger 只收到生命周期/错误元数据，不包含令牌、凭据值或凭据错误消息原文', async () => {
  const entries = [];
  const record = (level) => (message, meta) => {
    entries.push({ level, message, meta });
  };
  const logger = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake, gateway: { logger, tokenRecheckIntervalMs: 25 } });
  const token = TOKEN_A;
  const secret = 'LoggerSecret-4b3a2c1d';

  const client = await openAuthed(port);
  client.send({ type: 'audio', seq: 0, data: Buffer.from([1, 2, 3, 4]).toString('base64') });
  await waitUntil(() => fake.state.sentAudio.length === 1, 2000, 'audio forwarded');
  const saved = await httpRequest(port, 'POST', '/credentials', { token, body: { ref: 'LOG_SECRET', value: secret } });
  assert.equal(saved.status, 200);
  fake.state.credentialError = Object.assign(new Error(`rejected ${secret}`), { code: 'save-failed' });
  const rejected = await httpRequest(port, 'POST', '/credentials', { token, body: { ref: 'LOG_SECRET', value: secret } });
  assert.equal(rejected.status, 400);
  const unauthorized = await httpRequest(port, 'POST', '/credentials', { token: 'mlg_wrong_token', body: { ref: 'LOG_SECRET', value: secret } });
  assert.equal(unauthorized.status, 401);
  client.close();
  await client.waitClose();

  const logged = JSON.stringify(entries);
  assert.equal(logged.includes(token), false, 'token must never be logged');
  assert.equal(logged.includes('mlg_wrong_token'), false);
  assert.equal(logged.includes(secret), false, 'credential value must never be logged');
  assert.ok(entries.some((entry) => entry.level === 'debug' && /client connected/.test(entry.message)));
  assert.ok(entries.some((entry) => entry.level === 'warn' && /setCredential rejected/.test(entry.message)));

  // Defaults are exported for documentation/tests and match the v1.1 notes.
  assert.equal(GATEWAY_DEFAULTS.port, 17862);
  assert.equal(GATEWAY_DEFAULTS.audioBackpressureBytes, 4 * 1024 * 1024);
  assert.equal(GATEWAY_DEFAULTS.tokenRecheckIntervalMs, 30_000);
  assert.equal(GATEWAY_DEFAULTS.credentialsBodyLimitBytes, 64 * 1024);
  assert.equal(GATEWAY_DEFAULTS.bodyLimitBytes, 1024 * 1024);
});

/* -------------------------------------------------------------------------- */
/* Review fixes: M1 / L6 / L7 / L9 / L10 / L11                                 */
/* -------------------------------------------------------------------------- */

/** Minimal fake connection for white-box send-queue tests (no real socket). */
function fakeConn(gateway, overrides = {}) {
  const sent = [];
  const closes = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(data, options, cb) {
      sent.push(typeof data === 'string' ? data : data.toString());
      const callback = typeof options === 'function' ? options : cb;
      if (typeof callback === 'function') callback(null);
    },
    close(code, reason) {
      closes.push({ code, reason });
      ws.readyState = 2;
    },
    terminate() {
      ws.readyState = 3;
    },
    on() {},
    once() {},
    off() {},
    removeAllListeners() {},
  };
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const conn = {
    ws,
    authKind: 'token',
    connId: (gateway.connSeq = (gateway.connSeq ?? 0) + 1),
    token: '',
    tokenHash: '',
    remoteAddress: '127.0.0.1',
    lastSeq: null,
    muted: false,
    lastVoiceAt: null,
    voiceOnsetAt: null,
    lastInboundTokenCheckAt: Date.now(),
    lastSeenEpoch: null,
    pending: [],
    droppedAudioByRun: new Map(),
    pendingPong: null,
    slowClosed: false,
    closed: false,
    closedPromise,
    resolveClosed,
    inboundChain: Promise.resolve(),
    flushTimer: null,
    closeTimer: null,
    ...overrides,
  };
  gateway.conns.add(conn);
  return { conn, ws, sent, closes };
}

test('M1 控制帧背压：拥塞时丢弃 error/可丢弃广播、合并 pong、保留 important（含 transcript 字幕），超硬上限关闭慢消费者', async () => {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    controlBackpressureBytes: 100,
    maxOutboundBytesPerConnection: 1000,
  });
  activeGateways.push(gateway);
  const { conn, ws, sent, closes } = fakeConn(gateway);
  ws.bufferedAmount = 500; // above the soft control high-water, below the hard cap

  gateway.sendWsError(conn, 'bad-frame', 'boom');
  assert.equal(sent.length, 0, 'error frames are dropped while congested');
  assert.equal(gateway.getStats().droppedControlFrames, 1);

  gateway.handlePingFrame(conn, { t: 1 });
  gateway.handlePingFrame(conn, { t: 2 });
  gateway.handlePingFrame(conn, { t: 3 });
  assert.equal(sent.length, 0, 'pongs are coalesced, not sent while congested');
  assert.deepEqual(conn.pendingPong, { t: 3 });

  gateway.broadcast({ type: 'transcript', role: 'assistant', text: 'late caption', at: 1 });
  assert.equal(sent.length, 1, 'transcript is important: captions are NOT shed while the socket is congested');
  assert.deepEqual(JSON.parse(sent[0]), { type: 'transcript', role: 'assistant', text: 'late caption', at: 1 });
  assert.equal(gateway.getStats().droppedControlFrames, 1, 'only the error frame was dropped so far');

  // L5: `state` frames confirm mute changes, so they are important and are NOT
  // shed under the soft control high-water mark.
  gateway.broadcast({ type: 'state', state: 'attached' });
  assert.equal(sent.length, 2, 'state frames are important and survive soft congestion');
  assert.equal(JSON.parse(sent[1]).type, 'state');
  assert.equal(gateway.getStats().droppedControlFrames, 1);

  gateway.broadcast({ type: 'interaction', req: { requestId: 'r1', kind: 'approval' } });
  gateway.broadcast({ type: 'credential-request', request: { requestId: 'cred_1', ref: 'X' } });
  assert.equal(sent.length, 4, 'interaction + credential frames are important and still sent');
  assert.equal(JSON.parse(sent[2]).type, 'interaction');
  assert.equal(JSON.parse(sent[3]).type, 'credential-request');

  // Socket drains: the coalesced pong (latest t only) is flushed once.
  ws.bufferedAmount = 20;
  gateway.flushPendingPong(conn);
  assert.equal(sent.length, 5);
  assert.deepEqual(JSON.parse(sent[4]), { type: 'pong', t: 3 });
  assert.equal(conn.pendingPong, null);
  gateway.flushPendingPong(conn);
  assert.equal(sent.length, 5, 'pong is only flushed once');

  // Hard cap: even an important/error frame over the per-connection limit closes the socket.
  ws.bufferedAmount = 995;
  gateway.sendWsError(conn, 'bad-frame', 'x'.repeat(100));
  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 1013);
  assert.equal(conn.slowClosed, true);
  assert.equal(gateway.getStats().closedSlowConsumers, 1);
  assert.equal(gateway.getStats().droppedControlFrames, 2, 'the hard-cap drop is counted (soft error + hard-cap error)');
  // Nothing was handed to ws after the hard cap was hit.
  assert.equal(sent.length, 5);
  conn.closed = true;
  gateway.conns.delete(conn);
});

test('字幕背压：长回复连续音频下行使缓冲超过默认 1MiB 软高水位时 transcript 仍实时送达（不再被丢），重连快照也以 important 补发', async () => {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    // Defaults on purpose: controlBackpressureBytes = 1 MiB, hard cap = 16 MiB.
  });
  activeGateways.push(gateway);
  await gateway.start();
  assert.equal(gateway.getStats().tokenConnections, 0);
  try {
    const { conn, ws, sent, closes } = fakeConn(gateway);
    // A long spoken reply streams continuous downlink audio: the socket's outbound buffer sits
    // well above the 1 MiB soft control high-water mark (but below the 16 MiB hard cap).
    ws.bufferedAmount = 1.5 * 1024 * 1024;

    fake.emitTranscript({ role: 'assistant', text: '长回复第一段字幕。', at: 1700000000100 });
    // Missing `at` gets a finite fallback shared by the live frame and the replay buffer.
    fake.emitTranscript({ role: 'user', text: '没有时间戳的字幕' });
    assert.equal(sent.length, 2, 'both live captions are delivered while audio is congested');
    assert.equal(gateway.getStats().droppedControlFrames, 0, 'no transcript was shed');
    const first = JSON.parse(sent[0]);
    assert.deepEqual(first, { type: 'transcript', role: 'assistant', text: '长回复第一段字幕。', at: 1700000000100 });
    const second = JSON.parse(sent[1]);
    assert.equal(second.type, 'transcript');
    assert.equal(second.role, 'user');
    assert.equal(second.text, '没有时间戳的字幕');
    assert.equal(typeof second.at, 'number');
    assert.equal(Number.isFinite(second.at), true);

    // L5: state frames are important (mute confirmation), so soft congestion
    // no longer sheds them.
    fake.emitState('attached');
    assert.equal(sent.length, 3, 'state survives soft congestion');
    assert.equal(JSON.parse(sent[2]).type, 'state');
    assert.equal(gateway.getStats().droppedControlFrames, 0);

    // Reconnect snapshot under the same congestion: state + every buffered caption are important
    // and still handed to ws (order: state, then captions oldest-first).
    gateway.sendSnapshot(conn);
    assert.equal(sent.length, 6, 'snapshot state + 2 replayed captions were all sent despite congestion');
    assert.deepEqual(JSON.parse(sent[3]), stateFrameFor('attached', 1));
    assert.deepEqual(JSON.parse(sent[4]), first, 'replayed caption is identical to the live frame (same at for dedupe)');
    assert.deepEqual(JSON.parse(sent[5]), second);
    assert.equal(gateway.getStats().droppedControlFrames, 0, 'replay frames were not dropped');
    assert.equal(closes.length, 0, 'soft congestion must not close the socket');
    assert.equal(gateway.getStats().closedSlowConsumers, 0);

    // Hard cap still protects the gateway: an important frame that would cross the 16 MiB hard
    // limit closes the slow consumer instead of growing the buffer without bound.
    ws.bufferedAmount = 16 * 1024 * 1024 - 1;
    fake.emitTranscript({ role: 'assistant', text: '这条重要帧也会触发硬上限关闭'.repeat(4), at: 1700000000200 });
    assert.equal(closes.length, 1, 'hard cap closes the slow consumer even for an important frame');
    assert.equal(closes[0].code, 1013);
    assert.equal(gateway.getStats().closedSlowConsumers, 1);
    conn.closed = true;
    gateway.conns.delete(conn);
  } finally {
    await gateway.dispose();
  }
});

test('重连快照补发最近转写：最多 50 条最新（最旧在前）、与实时帧同形，idle 结束通话后清空缓冲', async () => {
  const { fake, port } = await makeGateway();
  fake.emitState('attached');
  const first = await openAuthed(port);
  assert.deepEqual(first.all[0], stateFrameFor('attached', 1), 'first connects to an already attached call');

  for (let i = 0; i < 55; i += 1) {
    fake.emitTranscript({ role: i % 2 === 0 ? 'user' : 'assistant', text: `字幕-${i}`, at: 1000 + i });
  }
  await first.waitFor((frame) => frame.type === 'transcript' && frame.at === 1054);
  await delay(80);
  assert.equal(first.all.filter((frame) => frame.type === 'transcript').length, 55, 'all 55 live captions were delivered');
  first.close();
  await first.waitClose();

  // Reconnect: the newest 50 lines are replayed right after the state frame, oldest first.
  const second = await openAuthed(port);
  await second.waitFor((frame) => frame.type === 'transcript' && frame.at === 1054);
  await delay(120);
  const replayed = second.all.filter((frame) => frame.type === 'transcript');
  assert.equal(replayed.length, 50, 'the replay buffer is bounded to the newest 50 captions');
  assert.equal(second.all[0].type, 'state');
  assert.equal(second.all[1].type, 'transcript', 'captions immediately follow the state snapshot');
  assert.deepEqual(replayed[0], { type: 'transcript', role: 'assistant', text: '字幕-5', at: 1005 });
  assert.deepEqual(replayed[49], { type: 'transcript', role: 'user', text: '字幕-54', at: 1054 });
  assert.deepEqual(replayed.map((frame) => frame.at), Array.from({ length: 50 }, (_, index) => 1005 + index));
  assert.equal(second.all.filter((frame) => frame.type === 'audio' || frame.type === 'audioEnd' || frame.type === 'error').length, 0, 'old audio / audioEnd / error are never replayed');

  // Host call ends → idle: the replay buffer is cleared. A client connecting while idle gets no captions.
  fake.emitState('idle');
  await second.waitFor((frame) => frame.type === 'state' && frame.state === 'idle');
  second.close();
  await second.waitClose();
  const third = await openAuthed(port);
  await delay(120);
  assert.equal(third.all[0].type, 'state');
  assert.equal(third.all[0].state, 'idle');
  assert.equal(third.all.filter((frame) => frame.type === 'transcript').length, 0, 'ended call captions are not replayed');
  third.close();
  await third.waitClose();

  // New call: only the new call's captions are replayed, never the previous call's.
  fake.emitState('attached');
  fake.emitTranscript({ role: 'assistant', text: '新通话字幕', at: 5000 });
  await delay(30);
  const fourth = await openAuthed(port);
  await fourth.waitFor((frame) => frame.type === 'transcript' && frame.at === 5000);
  await delay(100);
  assert.deepEqual(
    fourth.all.filter((frame) => frame.type === 'transcript'),
    [{ type: 'transcript', role: 'assistant', text: '新通话字幕', at: 5000 }],
  );
  fourth.close();
});

test('字幕缓冲跨通话：connecting 立即清空旧 replay；新通话快照只补发本通字幕且不重复；内部 callId 变化在漏掉状态通知时也清空', async () => {
  const { fake, port } = await makeGateway();
  fake.emitState('attached');
  fake.emitTranscript({ role: 'user', text: '第一通话字幕-6', at: 100, turn: '1:6', callId: 'call-1', final: true, revision: 1 });
  fake.emitTranscript({ role: 'assistant', text: '第一通助手回复', at: 200, callId: 'call-1' });

  // New call enters `connecting`: the previous call's replay buffer is cleared immediately.
  fake.emitState('connecting');
  fake.emitState('attached');
  fake.emitTranscript({ role: 'user', text: '第二通话字幕-6', at: 300, turn: '2:6', callId: 'call-2', final: true, revision: 1 });
  fake.emitTranscript({ role: 'user', text: '第二通第二句', at: 350, turn: '2:7', callId: 'call-2', final: true, revision: 1 });

  const client = await openAuthed(port);
  await client.waitFor((frame) => frame.type === 'transcript' && frame.at === 350);
  await delay(100);
  const replayed = client.all.filter((frame) => frame.type === 'transcript');
  assert.deepEqual(replayed, [
    { type: 'transcript', role: 'user', text: '第二通话字幕-6', at: 300, turn: '2:6' },
    { type: 'transcript', role: 'user', text: '第二通第二句', at: 350, turn: '2:7' },
  ], 'only the new call captions are replayed after connecting; internal callId never reaches the wire');
  client.close();
  await client.waitClose();

  // Missed state notification: a line carrying a different internal callId clears
  // the whole buffer first, so call2 rows (same raw turn numbering) never survive.
  fake.emitTranscript({ role: 'user', text: '第三通话字幕-6', at: 400, turn: '3:6', callId: 'call-3', final: true, revision: 1 });
  fake.emitTranscript({ role: 'assistant', text: '第三通助手回复', at: 450, callId: 'call-3' });
  const expectedThird = [
    { type: 'transcript', role: 'user', text: '第三通话字幕-6', at: 400, turn: '3:6' },
    { type: 'transcript', role: 'assistant', text: '第三通助手回复', at: 450 },
  ];
  const second = await openAuthed(port);
  await second.waitFor((frame) => frame.type === 'transcript' && frame.at === 450);
  await delay(100);
  assert.deepEqual(second.all.filter((frame) => frame.type === 'transcript'), expectedThird, 'callId change clears stale call2 captions');
  second.close();
  await second.waitClose();

  // A later reconnect replays the same snapshot exactly once (no duplicate accumulation across calls).
  const third = await openAuthed(port);
  await third.waitFor((frame) => frame.type === 'transcript' && frame.at === 450);
  await delay(100);
  assert.deepEqual(third.all.filter((frame) => frame.type === 'transcript'), expectedThird, 'reconnect snapshot contains no duplicate rows');
  third.close();
  await third.waitClose();
});

test('L9 audioEnd 队列：同 run 合并、总条目上限与总字节上限', async () => {
  // Part 1: coalescing + maxQueuedAudioEndFrames.
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    audioBackpressureBytes: 0,
    maxQueuedAudioChunks: 64,
    maxQueuedAudioEndFrames: 3,
    maxQueuedAudioBytes: 300_000,
  });
  activeGateways.push(gateway);
  const { conn, ws } = fakeConn(gateway);
  ws.bufferedAmount = 10; // > audioBackpressureBytes (0): nothing flushes while congested

  for (let i = 0; i < 6; i += 1) {
    gateway.broadcastAudio({ data: Buffer.alloc(512, 1), sampleRate: 24000, chunkId: `same-${i}`, runId: 'run-same', turnId: 't', last: true });
  }
  const sameEnds = conn.pending.filter((entry) => entry.kind === 'audioEnd');
  assert.equal(sameEnds.length, 1, 'repeated audioEnd for the same run are coalesced');
  assert.equal(sameEnds[0].runId, 'run-same');

  conn.pending.length = 0;
  for (let i = 0; i < 10; i += 1) {
    gateway.broadcastAudio({ data: Buffer.alloc(256, i), sampleRate: 24000, chunkId: `c-${i}`, runId: `run-${i}`, turnId: 't', last: true });
  }
  const ends = conn.pending.filter((entry) => entry.kind === 'audioEnd').map((entry) => entry.runId);
  assert.deepEqual(ends, ['run-7', 'run-8', 'run-9'], 'audioEnd frames are bounded, keeping the newest');
  assert.ok(gateway.getStats().droppedAudioEndFrames >= 7);
  conn.closed = true;
  gateway.conns.delete(conn);

  // Part 2: total byte cap sheds the oldest audio frames first.
  const fake2 = createFakeHost();
  const gateway2 = new RemoteGateway({
    port: 0,
    host: fake2.host,
    tokens: createTokens().port,
    audioBackpressureBytes: 0,
    maxQueuedAudioChunks: 64,
    maxQueuedAudioEndFrames: 8,
    maxQueuedAudioBytes: 50_000,
  });
  activeGateways.push(gateway2);
  const { conn: conn2, ws: ws2 } = fakeConn(gateway2);
  ws2.bufferedAmount = 10;
  for (let i = 0; i < 3; i += 1) {
    gateway2.broadcastAudio({ data: Buffer.alloc(16 * 1024, i), sampleRate: 24000, chunkId: `big-${i}`, runId: 'run-big', turnId: 't', last: false });
  }
  const queued = conn2.pending.filter((entry) => entry.kind === 'audio');
  const totalBytes = conn2.pending.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.ok(totalBytes <= 50_000, `queue bytes ${totalBytes} stay under the cap`);
  assert.equal(queued.length, 2, 'oldest audio frame was shed to respect the byte cap');
  assert.deepEqual(queued.map((entry) => entry.frame.includes('"big-0"')), [false, false], 'the oldest (big-0) frame was dropped');
  assert.equal(gateway2.getStats().droppedAudioChunks, 1);
  conn2.closed = true;
  gateway2.conns.delete(conn2);
});

test('L6 回执字段长度上限与 playedMs 合理上界：超限帧回 bad-frame 且不触发 host', async () => {
  const { gateway, fake, port } = await makeGateway();
  const client = await openAuthed(port);
  const longId = 'x'.repeat(129);
  const expectBadFrame = async (frame) => {
    client.send(frame);
    const error = await client.waitFor((entry) => entry.type === 'error' && entry.code === 'bad-frame');
    assert.equal(error.code, 'bad-frame');
  };
  await expectBadFrame({ type: 'played', runId: 'r', turnId: 't', chunkId: longId });
  await expectBadFrame({ type: 'played', runId: longId, turnId: 't', chunkId: 'c' });
  await expectBadFrame({ type: 'played', runId: 'r', turnId: longId, chunkId: 'c' });
  await expectBadFrame({ type: 'playedRun', runId: longId });
  await expectBadFrame({ type: 'playedRun', runId: 'r', turnId: longId });
  await expectBadFrame({ type: 'interrupt', playedMs: 3_600_001 });
  await expectBadFrame({ type: 'interrupt', playedMs: 1e12, runId: 'r' });
  await expectBadFrame({ type: 'interrupt', playedMs: 10, runId: longId });
  await expectBadFrame({ type: 'interrupt', playedMs: 10, runId: 'r', turnId: longId });
  assert.equal(fake.state.playbackEvents.length, 0, 'rejected receipts never reach host.onPlaybackEvent');
  assert.equal(fake.state.interruptions, 0);

  // Boundaries and valid frames still work.
  client.send({ type: 'played', runId: 'r'.repeat(128), turnId: 't', chunkId: 'c'.repeat(128) });
  client.send({ type: 'playedRun', runId: 'r'.repeat(128), turnId: 't'.repeat(128) });
  client.send({ type: 'interrupt', playedMs: 3_600_000, runId: 'r', turnId: 't' });
  await waitUntil(() => fake.state.playbackEvents.length === 3, 2000, 'valid boundary receipts reach host');
  assert.equal(fake.state.playbackEvents[0].kind, 'played');
  assert.equal(fake.state.playbackEvents[0].chunkId.length, 128);
  assert.equal(fake.state.playbackEvents[1].kind, 'playedRun');
  assert.deepEqual(fake.state.playbackEvents[2], { kind: 'interrupted', playedMs: 3_600_000, runId: 'r', turnId: 't' });
  assert.equal(fake.state.interruptions, 1);
  assert.equal(gateway.getStats().connections, 1);
  client.close();
  await client.waitClose();
});

test('L7 handleRequest：disposed 入口与 await 之后均返回 503 service-unavailable', async () => {
  const makeRes = () => ({
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status: 0,
    body: '',
    headers: undefined,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body) {
      this.body = typeof body === 'string' ? body : String(body);
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });
  const makeReq = (token) => ({
    method: 'GET',
    url: '/state',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    socket: { remoteAddress: '127.0.0.1' },
    resume() {},
    destroy() {},
  });

  // 1) Entry check: a disposed gateway answers 503 without touching the host.
  const fake1 = createFakeHost();
  const gateway1 = new RemoteGateway({ port: 0, host: fake1.host, tokens: createTokens().port });
  activeGateways.push(gateway1);
  await gateway1.dispose();
  const res1 = makeRes();
  await gateway1.handleRequest(makeReq(TOKEN_A), res1);
  assert.equal(res1.status, 503);
  assert.equal(JSON.parse(res1.body).error.code, 'service-unavailable');

  // 2) Dispose while verifyToken is awaiting: the late request must get 503.
  const fake2 = createFakeHost();
  const tokens2 = createTokens();
  const originalVerify = tokens2.port.verifyToken;
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let entered = false;
  tokens2.port.verifyToken = async (token) => {
    entered = true;
    await gate;
    return originalVerify(token);
  };
  const gateway2 = new RemoteGateway({ port: 0, host: fake2.host, tokens: tokens2.port });
  activeGateways.push(gateway2);
  await gateway2.start();
  const res2 = makeRes();
  const handling = gateway2.handleRequest(makeReq(TOKEN_A), res2);
  await waitUntil(() => entered, 1000, 'verifyToken entered');
  await gateway2.dispose();
  releaseGate();
  await handling;
  assert.equal(res2.status, 503);
  assert.equal(JSON.parse(res2.body).error.code, 'service-unavailable');
  assert.equal(res2.body.includes(TOKEN_A), false);
});

test('L10 epoch 仅在令牌校验成功后推进；校验暂时失败时下一帧立即重试', async () => {
  const fake = createFakeHost();
  const epoch = 1;
  let calls = 0;
  let failFirst = true;
  const tokens = {
    get revocationEpoch() {
      return epoch;
    },
    async verifyToken(token) {
      calls += 1;
      if (token !== TOKEN_A) return undefined;
      if (failFirst) {
        failFirst = false;
        throw new Error('transient token store failure');
      }
      return { id: 't1', tokenHash: 'h', label: 'test', createdAt: 1 };
    },
  };
  const gateway = new RemoteGateway({ port: 0, host: fake.host, tokens });
  activeGateways.push(gateway);
  const { conn } = fakeConn(gateway, {
    token: TOKEN_A,
    tokenHash: sha256Hex(TOKEN_A),
    lastSeenEpoch: 0,
    lastInboundTokenCheckAt: Date.now(),
  });
  await gateway.handleWsMessage(conn, JSON.stringify({ type: 'mute', muted: true }), false);
  assert.equal(calls, 1);
  assert.equal(conn.lastSeenEpoch, 0, 'a failed verification must not advance the observed epoch');
  assert.equal(fake.state.muteCalls.length, 0);
  assert.equal(conn.muted, false, 'a frame rejected before handling must not change per-connection mute');

  await gateway.handleWsMessage(conn, JSON.stringify({ type: 'mute', muted: true }), false);
  assert.equal(calls, 2, 'the next inbound frame retries immediately (epoch still changed)');
  assert.equal(conn.lastSeenEpoch, 1);
  assert.equal(conn.muted, true, 'WS mute updates this connection only');
  assert.equal(fake.state.muteCalls.length, 0, 'WS mute never calls host.mute');

  // Within the periodic interval the epoch is unchanged: no further verify.
  await gateway.handleWsMessage(conn, JSON.stringify({ type: 'mute', muted: false }), false);
  assert.equal(calls, 2);
  assert.equal(conn.muted, false);
  assert.equal(fake.state.muteCalls.length, 0);
  conn.closed = true;
  gateway.conns.delete(conn);
});

test('L11 令牌校验短缓存：命中缓存、TTL 过期重验、epoch 变化与吊销通知即时失效', async () => {
  const makeRevocablePort = (withEpoch) => {
    const records = new Map([[TOKEN_A, { id: 't1', tokenHash: 'h1', label: 'a', createdAt: 1 }]]);
    let epoch = 0;
    let verifyCalls = 0;
    const listeners = new Set();
    const port = {
      async verifyToken(token) {
        verifyCalls += 1;
        return records.has(token) ? { ...records.get(token) } : undefined;
      },
      onTokenRevoked(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    if (withEpoch) {
      Object.defineProperty(port, 'revocationEpoch', { get: () => epoch, enumerable: true });
    }
    return {
      port,
      get verifyCalls() {
        return verifyCalls;
      },
      revoke(token) {
        epoch += 1;
        records.delete(token);
        for (const cb of [...listeners]) cb(sha256Hex(token));
      },
    };
  };

  // (a) epoch-aware store
  const revocableA = makeRevocablePort(true);
  const fakeA = createFakeHost();
  const gatewayA = new RemoteGateway({ port: 0, host: fakeA.host, tokens: revocableA.port, tokenVerifyCacheMs: 5000 });
  activeGateways.push(gatewayA);
  await gatewayA.start();
  assert.equal((await httpRequest(gatewayA.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
  assert.equal((await httpRequest(gatewayA.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
  assert.equal(revocableA.verifyCalls, 1, 'second request served from the short-lived cache');
  // New WS handshake also uses the cached verification.
  const wsClient = await openAuthed(gatewayA.port);
  assert.equal(revocableA.verifyCalls, 1, 'WS handshake reused the cached verification');
  wsClient.close();
  await wsClient.waitClose();
  // Revoke: bump epoch + notify; the next HTTP request re-verifies and gets 401.
  revocableA.revoke(TOKEN_A);
  assert.equal((await httpRequest(gatewayA.port, 'GET', '/state', { token: TOKEN_A })).status, 401);
  assert.equal(revocableA.verifyCalls, 2, 'epoch change invalidates the cache immediately');

  // (b) onTokenRevoked-only store (no numeric epoch): hash-keyed eviction.
  const revocableB = makeRevocablePort(false);
  const fakeB = createFakeHost();
  const gatewayB = new RemoteGateway({ port: 0, host: fakeB.host, tokens: revocableB.port, tokenVerifyCacheMs: 5000 });
  activeGateways.push(gatewayB);
  await gatewayB.start();
  assert.equal((await httpRequest(gatewayB.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
  assert.equal((await httpRequest(gatewayB.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
  assert.equal(revocableB.verifyCalls, 1);
  revocableB.revoke(TOKEN_A);
  assert.equal((await httpRequest(gatewayB.port, 'GET', '/state', { token: TOKEN_A })).status, 401);
  assert.equal(revocableB.verifyCalls, 2, 'revocation notice evicts the cached token');

  // (c) TTL expiry re-verifies (revocation-aware port, no revocation happens).
  const fakeC = createFakeHost();
  let callsC = 0;
  let epochC = 0;
  const portC = {
    get revocationEpoch() {
      return epochC;
    },
    async verifyToken(token) {
      callsC += 1;
      return token === TOKEN_A ? { id: 't1', tokenHash: 'h', label: 'a', createdAt: 1 } : undefined;
    },
  };
  const gatewayC = new RemoteGateway({ port: 0, host: fakeC.host, tokens: portC, tokenVerifyCacheMs: 40 });
  activeGateways.push(gatewayC);
  await gatewayC.start();
  // Deterministic clock so scheduler jitter between two requests cannot expire
  // the 40ms TTL on a loaded machine.
  const realDateNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    assert.equal((await httpRequest(gatewayC.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
    assert.equal((await httpRequest(gatewayC.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
    assert.equal(callsC, 1);
    fakeNow += 100;
    assert.equal((await httpRequest(gatewayC.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
    assert.equal(callsC, 2, 'expired cache entry is re-verified');
  } finally {
    Date.now = realDateNow;
  }
});

test('L11 同源认证失败节流：超预算 429（跳过验证），冷却后恢复；Origin 白名单纵深', async () => {
  const fake = createFakeHost();
  const tokens = createTokens();
  let verifyCalls = 0;
  const originalVerify = tokens.port.verifyToken;
  tokens.port.verifyToken = async (token) => {
    verifyCalls += 1;
    return originalVerify(token);
  };
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: tokens.port,
    authFailureLimit: 3,
    authFailureWindowMs: 5000,
    authFailureCooldownMs: 80,
    allowedOrigins: ['https://app.example'],
  });
  activeGateways.push(gateway);
  await gateway.start();
  // Deterministic clock: the 80ms cooldown / 5000ms window must not depend on
  // real scheduler latency between two requests.
  const realDateNow = Date.now;
  let fakeNow = 5_000_000;
  Date.now = () => fakeNow;
  try {
    // Origin allowlist: forbidden origin rejected before auth even with a valid token.
    const evil = await httpRequest(gateway.port, 'GET', '/state', { token: TOKEN_A, headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    assert.equal(evil.json.error.code, 'forbidden-origin');
    // Allowed origin and requests without Origin (native clients) still work.
    assert.equal((await httpRequest(gateway.port, 'GET', '/state', { token: TOKEN_A, headers: { Origin: 'https://app.example' } })).status, 200);
    assert.equal((await httpRequest(gateway.port, 'GET', '/state', { token: TOKEN_A })).status, 200);

    for (let i = 0; i < 3; i += 1) {
      const failed = await httpRequest(gateway.port, 'GET', '/state', { token: `mlg_wrong_token_${i}` });
      assert.equal(failed.status, 401);
    }
    const callsBeforeThrottle = verifyCalls;
    const blocked = await httpRequest(gateway.port, 'GET', '/state', { token: TOKEN_A });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.code, 'too-many-requests');
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.equal(verifyCalls, callsBeforeThrottle, 'throttled requests never call verifyToken');
    // WS upgrade from the same source is throttled with 429 too.
    await assert.rejects(
      connectWs(wsUrl(gateway.port), { headers: { Authorization: `Bearer ${TOKEN_A}` } }),
      (error) => error.statusCode === 429,
    );
    assert.equal(verifyCalls, callsBeforeThrottle);

    // After the cooldown a valid token succeeds and clears the failure record.
    fakeNow += 200;
    assert.equal((await httpRequest(gateway.port, 'GET', '/state', { token: TOKEN_A })).status, 200);
    // WS upgrade with a forbidden Origin is rejected with 403.
    await assert.rejects(
      connectWs(wsUrl(gateway.port), { headers: { Authorization: `Bearer ${TOKEN_A}`, Origin: 'https://evil.example' } }),
      (error) => error.statusCode === 403,
    );
  } finally {
    Date.now = realDateNow;
  }
});

test('C1 intent 审批应答：approval 透传可选 remember / decision，拒绝非法组合', async () => {
  const fake = createFakeHost();
  const { port } = await makeGateway({ fake });
  fake.emitNewInteraction(makeInteraction('intent-1', 'approval'));
  const answer = (requestId, body) => httpRequest(port, 'POST', `/interactions/${requestId}/answer`, { token: TOKEN_A, body });

  // outcome + remember:true passes through untouched.
  let res = await answer('intent-1', { kind: 'approval', outcome: 'allowed-once', remember: true });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.state.answers[0].answer, { kind: 'approval', outcome: 'allowed-once', remember: true });

  // decision-only is accepted and passed through; kind can be inferred.
  fake.emitNewInteraction(makeInteraction('intent-2', 'approval'));
  res = await answer('intent-2', { decision: 'remember-reject' });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.state.answers[1].answer, { kind: 'approval', decision: 'remember-reject' });

  // outcome + remember + explicit decision together.
  fake.emitNewInteraction(makeInteraction('intent-3', 'approval'));
  res = await answer('intent-3', { kind: 'approval', outcome: 'rejected', remember: true, decision: 'reject' });
  assert.equal(res.status, 200);
  assert.deepEqual(fake.state.answers[2].answer, { kind: 'approval', outcome: 'rejected', remember: true, decision: 'reject' });

  // Invalid combinations are rejected before reaching the host.
  fake.emitNewInteraction(makeInteraction('intent-4', 'approval'));
  const before = fake.state.answers.length;
  for (const body of [
    { kind: 'approval' },
    { kind: 'approval', remember: true },
    { kind: 'approval', outcome: 'allowed-always' },
    { kind: 'approval', decision: '' },
    { kind: 'approval', decision: 5 },
    { kind: 'approval', decision: 'x'.repeat(65) },
    { kind: 'approval', outcome: 'allowed-once', remember: 'yes' },
  ]) {
    const bad = await answer('intent-4', body);
    assert.equal(bad.status, 400, JSON.stringify(body));
    assert.equal(bad.json.error.code, 'invalid-answer');
  }
  assert.equal(fake.state.answers.length, before, 'invalid answers never reach host.answerInteraction');
  assert.equal(fake.state.pending.some((req) => req.requestId === 'intent-4'), true, 'request stays pending');
});

/* -------------------------------------------------------------------------- */
/* POST /pairing/redeem — pairing token -> long-lived device token            */
/* -------------------------------------------------------------------------- */

test('POST /pairing/redeem：仅用配对令牌 Bearer 即可兑换（无需 owner/设备令牌）；配对令牌此后失效，设备令牌可做 HTTP/WS 认证，吊销后 401', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mlg-gw-redeem-'));
  const store = new JsonStore({ dataDir: dir });
  try {
    const fake = createFakeHost();
    fake.state.callState = 'attached';
    const gateway = new RemoteGateway({ port: 0, host: fake.host, tokens: store });
    activeGateways.push(gateway);
    await gateway.start();
    const port = gateway.port;

    const pairing = await store.createToken('我的手机', { kind: 'pairing', ttlMs: 15 * 60_000 });
    assert.equal(pairing.record.kind, 'pairing');

    // A pairing token is NOT a general credential: normal HTTP and WS reject it.
    const pairingState = await httpRequest(port, 'GET', '/state', { token: pairing.token });
    assert.equal(pairingState.status, 401);
    assert.equal(pairingState.json.error.code, 'unauthorized');
    await assert.rejects(
      connectWs(wsUrl(port), { headers: { Authorization: `Bearer ${pairing.token}` } }),
      (error) => error.statusCode === 401,
    );

    // Redeem with ONLY the pairing token as Bearer; no body, no Content-Type, no owner cookie/session.
    const redeemed = await httpRequest(port, 'POST', '/pairing/redeem', { token: pairing.token });
    assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
    assert.equal(redeemed.headers.get('cache-control'), 'no-store');
    assert.equal(redeemed.headers.get('www-authenticate'), null);
    assert.deepEqual(Object.keys(redeemed.json).sort(), ['expiresAt', 'ok', 'record', 'token']);
    assert.equal(redeemed.json.ok, true);
    assert.equal(redeemed.json.expiresAt, null);
    assert.match(redeemed.json.token, /^mlg_[A-Za-z0-9_-]{43}$/u);
    assert.notEqual(redeemed.json.token, pairing.token);
    assert.deepEqual(Object.keys(redeemed.json.record).sort(), ['createdAt', 'id', 'kind', 'label']);
    assert.equal(redeemed.json.record.kind, 'device');
    assert.equal(redeemed.json.record.label, '我的手机');
    assert.notEqual(redeemed.json.record.id, pairing.record.id);
    assert.equal(typeof redeemed.json.record.createdAt, 'number');
    assert.equal(redeemed.text.includes('tokenHash'), false);
    assert.equal(redeemed.text.includes(pairing.record.id), false, 'the consumed pairing record is never echoed');
    assert.equal(redeemed.text.includes(pairing.token), false);

    // Store: pairing consumed + revoked; new device record active, same label, new id, no expiry.
    assert.equal(await store.verifyToken(pairing.token), undefined);
    const verified = await store.verifyToken(redeemed.json.token);
    assert.ok(verified);
    assert.deepEqual(verified, {
      id: redeemed.json.record.id,
      tokenHash: sha256Hex(redeemed.json.token),
      label: '我的手机',
      createdAt: redeemed.json.record.createdAt,
      kind: 'device',
    });
    assert.equal(verified.expiresAt, undefined);
    assert.equal(verified.revokedAt, undefined);
    const active = await store.listTokens();
    assert.deepEqual(active.map((token) => [token.id, token.label, token.kind]), [
      [redeemed.json.record.id, '我的手机', 'device'],
    ]);
    const audit = await store.listTokens({ includeRevoked: true });
    const oldPairing = audit.find((token) => token.id === pairing.record.id);
    assert.ok(oldPairing);
    assert.equal(oldPairing.kind, 'pairing');
    assert.equal(typeof oldPairing.consumedAt, 'number');
    assert.equal(oldPairing.revokedAt, oldPairing.consumedAt);
    assert.equal(oldPairing.consumedAt, redeemed.json.record.createdAt);

    // Device token authenticates normal HTTP and the WS /audio upgrade.
    const state = await httpRequest(port, 'GET', '/state', { token: redeemed.json.token });
    assert.equal(state.status, 200);
    assert.deepEqual(state.json, { state: 'attached', globalMuted: false, mutedConnections: {} });
    const client = await openAuthed(port, redeemed.json.token);
    assert.equal(gateway.getStats().tokenConnections, 1);
    client.close();
    await waitUntil(() => gateway.getStats().connections === 0, 2000, 'device connection closed');

    // Replay of the consumed pairing token -> 410 already-consumed; device token unaffected.
    const replay = await httpRequest(port, 'POST', '/pairing/redeem', { token: pairing.token });
    assert.equal(replay.status, 410);
    assert.equal(replay.json.ok, false);
    assert.equal(replay.json.error.code, 'already-consumed');
    assert.equal(replay.headers.get('www-authenticate'), null);
    assert.ok(await store.verifyToken(redeemed.json.token));
    // A device token cannot be redeemed for another device token -> 401 invalid-token.
    const deviceRedeem = await httpRequest(port, 'POST', '/pairing/redeem', { token: redeemed.json.token });
    assert.equal(deviceRedeem.status, 401);
    assert.equal(deviceRedeem.json.error.code, 'invalid-token');
    assert.match(deviceRedeem.headers.get('www-authenticate') ?? '', /^Bearer /);

    // Desktop revokes the device token -> the next HTTP request is 401 and WS handshake is rejected.
    assert.equal(await store.revokeToken(redeemed.json.record.id), true);
    const revokedState = await httpRequest(port, 'GET', '/state', { token: redeemed.json.token });
    assert.equal(revokedState.status, 401);
    assert.equal(revokedState.json.error.code, 'unauthorized');
    await assert.rejects(
      connectWs(wsUrl(port), { headers: { Authorization: `Bearer ${redeemed.json.token}` } }),
      (error) => error.statusCode === 401,
    );

    // The phone must scan a new QR: a fresh pairing token redeems to a new device token again.
    const fresh = await store.createToken('我的手机', { kind: 'pairing', ttlMs: 15 * 60_000 });
    const again = await httpRequest(port, 'POST', '/pairing/redeem', { token: fresh.token, body: {} });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.record.kind, 'device');
    assert.equal(again.json.record.label, '我的手机');
    assert.notEqual(again.json.record.id, redeemed.json.record.id);
    assert.equal((await httpRequest(port, 'GET', '/state', { token: again.json.token })).status, 200);
    // An explicit JSON Content-Type with a zero-length body is treated like `{}`.
    const fresh2 = await store.createToken('空 body', { kind: 'pairing', ttlMs: 15 * 60_000 });
    const emptyJsonBody = await httpRequest(port, 'POST', '/pairing/redeem', { token: fresh2.token, rawBody: '', contentType: 'application/json' });
    assert.equal(emptyJsonBody.status, 200, JSON.stringify(emptyJsonBody.json));
    assert.equal(emptyJsonBody.json.record.label, '空 body');
    assert.equal(emptyJsonBody.json.record.kind, 'device');
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /pairing/redeem 错误码：401 invalid-token（缺失/未知/过期/已吊销/设备令牌）、400 bad-request（坏 body 不消费令牌）、415、405；label 覆盖成功', async () => {
  const base = 1_800_300_000_000;
  let clock = base;
  const dir = await mkdtemp(path.join(tmpdir(), 'mlg-gw-redeem-err-'));
  const store = new JsonStore({ dataDir: dir, now: () => clock });
  try {
    const fake = createFakeHost();
    fake.state.callState = 'paused';
    const gateway = new RemoteGateway({ port: 0, host: fake.host, tokens: store });
    activeGateways.push(gateway);
    await gateway.start();
    const port = gateway.port;

    // Missing / malformed Authorization -> 401 invalid-token with WWW-Authenticate.
    for (const options of [{}, { headers: { Authorization: 'Basic dXNlcjpwYXNz' } }, { headers: { Authorization: 'Bearer' } }]) {
      const res = await httpRequest(port, 'POST', '/pairing/redeem', options);
      assert.equal(res.status, 401, JSON.stringify(options));
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error.code, 'invalid-token');
      assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer /);
    }
    // Unknown token -> 401 invalid-token.
    const unknown = await httpRequest(port, 'POST', '/pairing/redeem', { token: 'mlg_not_a_pairing_token' });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.json.error.code, 'invalid-token');

    // Expired pairing token -> 401 invalid-token; nothing minted, record untouched.
    const expired = await store.createToken('过期', { kind: 'pairing', ttlMs: 60_000 });
    clock += 60_000;
    const expiredRes = await httpRequest(port, 'POST', '/pairing/redeem', { token: expired.token });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.json.error.code, 'invalid-token');
    // Revoked pairing token (e.g. QR modal closed before scan) -> 401 invalid-token.
    const revoked = await store.createToken('已吊销', { kind: 'pairing', ttlMs: 60_000 });
    await store.revokeToken(revoked.record.id);
    const revokedRes = await httpRequest(port, 'POST', '/pairing/redeem', { token: revoked.token });
    assert.equal(revokedRes.status, 401);
    assert.equal(revokedRes.json.error.code, 'invalid-token');
    let all = await store.listTokens({ includeRevoked: true, includeExpired: true });
    assert.equal(all.length, 2, 'failed redemptions must not mint device tokens');
    assert.equal(all.every((token) => token.consumedAt === undefined), true);

    // A valid pairing token survives malformed bodies: every bad request is 400 bad-request and never consumes it.
    const good = await store.createToken('  手机 A  ', { kind: 'pairing', ttlMs: 15 * 60_000 });
    assert.equal(good.record.label, '手机 A');
    const badRequests = [
      { body: [] },
      { body: 'text' },
      { body: 42 },
      { body: { label: 7 } },
      { body: { label: '   ' } },
      { body: { label: 'x'.repeat(129) } },
      { body: { label: 'bad\nlabel' } },
      { rawBody: '{not json', contentType: 'application/json' },
    ];
    for (const bad of badRequests) {
      const res = await httpRequest(port, 'POST', '/pairing/redeem', { token: good.token, ...bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error.code, 'bad-request', JSON.stringify(bad));
    }
    // Body present but Content-Type is not JSON -> 415, token untouched.
    const wrongType = await httpRequest(port, 'POST', '/pairing/redeem', { token: good.token, body: { label: 'x' }, contentType: 'text/plain' });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.json.error.code, 'unsupported-media-type');
    // The pairing token is still unconsumed and redeemable after all those failed requests.
    assert.equal((await store.verifyToken(good.token)).kind, 'pairing');
    assert.equal((await store.listTokens()).filter((token) => token.revokedAt === undefined).length, 1);

    // Redeem with a JSON label override succeeds; the pairing record keeps its own label.
    clock += 1_000;
    const ok = await httpRequest(port, 'POST', '/pairing/redeem', { token: good.token, body: { label: '  新名字  ' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.record.label, '新名字');
    assert.equal(ok.json.record.kind, 'device');
    assert.notEqual(ok.json.record.id, good.record.id);
    assert.equal(ok.json.expiresAt, null);
    assert.equal(ok.json.record.createdAt, clock);
    assert.equal(await store.verifyToken(good.token), undefined);
    all = await store.listTokens({ includeRevoked: true, includeExpired: true });
    const goodRecord = all.find((token) => token.id === good.record.id);
    assert.equal(goodRecord.label, '手机 A');
    assert.equal(goodRecord.consumedAt, clock);
    assert.equal(goodRecord.revokedAt, clock);

    // Replay -> 410 already-consumed; the device token cannot redeem -> 401 invalid-token.
    const replay = await httpRequest(port, 'POST', '/pairing/redeem', { token: good.token });
    assert.equal(replay.status, 410);
    assert.equal(replay.json.error.code, 'already-consumed');
    const asDevice = await httpRequest(port, 'POST', '/pairing/redeem', { token: ok.json.token });
    assert.equal(asDevice.status, 401);
    assert.equal(asDevice.json.error.code, 'invalid-token');

    // Method / path rules: non-POST on /pairing/redeem requires normal auth, then 405 Allow: POST.
    const getWithDevice = await httpRequest(port, 'GET', '/pairing/redeem', { token: ok.json.token });
    assert.equal(getWithDevice.status, 405);
    assert.equal(getWithDevice.json.error.code, 'method-not-allowed');
    assert.equal(getWithDevice.headers.get('allow'), 'POST');
    const getNoAuth = await httpRequest(port, 'GET', '/pairing/redeem');
    assert.equal(getNoAuth.status, 401);
    const getWithPairing = await httpRequest(port, 'GET', '/pairing/redeem', { token: good.token });
    assert.equal(getWithPairing.status, 401);
    // Unknown paths still 404 after normal device auth; pairing tokens are rejected everywhere else.
    const unknownPath = await httpRequest(port, 'GET', '/pairing/other', { token: ok.json.token });
    assert.equal(unknownPath.status, 404);
    const pairingElsewhere = await httpRequest(port, 'POST', '/control/mute', { token: good.token, body: { muted: true } });
    assert.equal(pairingElsewhere.status, 401);
    assert.equal(fake.state.muteCalls.length, 0, 'a rejected pairing token must never reach the host');
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /pairing/redeem 速率限制：同源失败预算耗尽后 429（有效配对令牌也先被限流且不被消费），冷却后可兑换成功', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mlg-gw-redeem-rl-'));
  const store = new JsonStore({ dataDir: dir });
  try {
    const fake = createFakeHost();
    const gateway = new RemoteGateway({
      port: 0,
      host: fake.host,
      tokens: store,
      authFailureLimit: 3,
      authFailureWindowMs: 10_000,
      authFailureCooldownMs: 160,
    });
    activeGateways.push(gateway);
    await gateway.start();
    const port = gateway.port;
    const pairing = await store.createToken('限流测试', { kind: 'pairing', ttlMs: 15 * 60_000 });

    for (let i = 0; i < 3; i += 1) {
      const failed = await httpRequest(port, 'POST', '/pairing/redeem', { token: `mlg_wrong_redeem_${i}` });
      assert.equal(failed.status, 401);
      assert.equal(failed.json.error.code, 'invalid-token');
    }
    // Budget exhausted: a VALID pairing token is throttled before any verification/redemption.
    const blocked = await httpRequest(port, 'POST', '/pairing/redeem', { token: pairing.token });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error.code, 'too-many-requests');
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
    assert.equal((await store.verifyToken(pairing.token)).kind, 'pairing', 'a throttled redeem must not consume the token');
    // Normal device-auth endpoints from the same source share the per-source budget.
    const stateBlocked = await httpRequest(port, 'GET', '/state', { token: 'mlg_wrong' });
    assert.equal(stateBlocked.status, 429);

    await delay(320);
    // After the cooldown the valid pairing token redeems; success clears the failure record.
    const ok = await httpRequest(port, 'POST', '/pairing/redeem', { token: pairing.token });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.record.kind, 'device');
    const afterSuccess = await httpRequest(port, 'POST', '/pairing/redeem', { token: 'mlg_wrong_again' });
    assert.equal(afterSuccess.status, 401);
    assert.equal(afterSuccess.json.error.code, 'invalid-token');
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /pairing/redeem：仅实现 verifyToken 的旧 TokenPort 返回 500 internal（不伪造成立）', async () => {
  const tokens = createTokens();
  const { port } = await makeGateway({ tokens });
  const res = await httpRequest(port, 'POST', '/pairing/redeem', { token: TOKEN_A });
  assert.equal(res.status, 500);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, 'internal');
});

test('H-1 two-signal gateway audio: scopeEnd:true is forwarded only on the scope-closing chunk (last:false, NO audioEnd); a last:true chunk never carries scopeEnd and still emits audioEnd; host onRunAudioEnd → independent audioEnd{runId}; empty runId ignored', async () => {
  const { fake, port } = await makeGateway();
  const client = await openAuthed(port);
  const pcm = (fill) => Buffer.alloc(16, fill);
  // Ordinary chunk: exact historical frame shape (no scopeEnd field).
  fake.emitAudio({ data: pcm(1), sampleRate: 24000, chunkId: 'c1', runId: 'run-s', turnId: 't1', last: false });
  const first = await client.waitFor((item) => item.type === 'audio' && item.chunkId === 'c1');
  assert.deepEqual(first, {
    type: 'audio',
    data: pcm(1).toString('base64'),
    sampleRate: 24000,
    chunkId: 'c1',
    runId: 'run-s',
    turnId: 't1',
    last: false,
  });
  assert.equal('scopeEnd' in first, false, 'scopeEnd is omitted unless true (backward-compatible frame shape)');
  // Scope-closing chunk from response.audio.done: last:false + scopeEnd:true, no audioEnd.
  fake.emitAudio({ data: pcm(2), sampleRate: 24000, chunkId: 'c2', runId: 'run-s', turnId: 't1', last: false, scopeEnd: true });
  const second = await client.waitFor((item) => item.type === 'audio' && item.chunkId === 'c2');
  assert.equal(second.last, false, 'scopeEnd never marks a run terminal chunk');
  assert.equal(second.scopeEnd, true, 'scopeEnd:true is forwarded on the scope-closing audio frame');
  await delay(40);
  assert.equal(client.all.some((item) => item.type === 'audioEnd' && item.runId === 'run-s'), false, 'scopeEnd emits NO audioEnd');
  // Carrier chunk at the true terminal: last:true, followed immediately by audioEnd; scopeEnd is suppressed.
  fake.emitAudio({ data: pcm(3), sampleRate: 24000, chunkId: 'c3', runId: 'run-s', turnId: 't1', last: true, scopeEnd: true });
  const third = await client.waitFor((item) => item.type === 'audio' && item.chunkId === 'c3');
  assert.equal(third.last, true);
  assert.equal('scopeEnd' in third, false, 'a last:true terminal carrier never carries scopeEnd');
  const carrierEnd = await client.waitFor((item) => item.type === 'audioEnd' && item.runId === 'run-s');
  assert.deepEqual(carrierEnd, { type: 'audioEnd', runId: 'run-s' });
  const indexOfC3 = client.all.findIndex((item) => item.type === 'audio' && item.chunkId === 'c3');
  const indexOfEnd = client.all.findIndex((item) => item.type === 'audioEnd' && item.runId === 'run-s');
  assert.equal(indexOfEnd, indexOfC3 + 1, 'audioEnd still immediately follows its last:true carrier chunk');
  // Independent audioEnd for a run whose carrier was already flushed with scopeEnd at response.audio.done.
  fake.emitAudio({ data: pcm(4), sampleRate: 24000, chunkId: 'd1', runId: 'run-ind', turnId: 't2', last: false, scopeEnd: true });
  await client.waitFor((item) => item.type === 'audio' && item.chunkId === 'd1');
  assert.equal(client.all.some((item) => item.type === 'audioEnd' && item.runId === 'run-ind'), false);
  fake.emitRunAudioEnd('run-ind');
  const independent = await client.waitFor((item) => item.type === 'audioEnd' && item.runId === 'run-ind');
  assert.deepEqual(independent, { type: 'audioEnd', runId: 'run-ind' });
  // A buggy host emitting an empty runId never produces an audioEnd frame.
  fake.emitRunAudioEnd('');
  await delay(20);
  assert.equal(client.all.some((item) => item.type === 'audioEnd' && item.runId === ''), false);
  client.close();
  await client.waitClose();
});

test('P1 gateway live captions: host drafts (final:false + runId) broadcast as ordinary transcript frames (no extra wire fields); draft→draft→final of the same run collapse into ONE reconnect-replay entry (latest text, stable at); finalized-only lines keep their behavior', async () => {
  const { fake, port } = await makeGateway();
  const first = await openAuthed(port);
  fake.emitState('attached');
  await first.waitFor((frame) => frame.type === 'state' && frame.state === 'attached');

  // Live draft from output.transcript.updated.
  fake.emitTranscript({ role: 'assistant', text: '草稿一', at: 500, final: false, runId: 'run-draft' });
  const liveDraft = await first.waitFor((frame) => frame.type === 'transcript' && frame.at === 500);
  assert.deepEqual(liveDraft, { type: 'transcript', role: 'assistant', text: '草稿一', at: 500 }, 'final/runId metadata never reaches the wire');
  // Newer draft of the same run (same stable at), then the finalized version replacing it.
  fake.emitTranscript({ role: 'assistant', text: '草稿一，补充中', at: 500, final: false, runId: 'run-draft' });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '草稿一，补充中');
  fake.emitTranscript({ role: 'assistant', text: '最终定稿字幕。', at: 500, final: true, runId: 'run-draft' });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '最终定稿字幕。');
  // A user line and an unrelated finalized line with ordinary shapes.
  fake.emitTranscript({ role: 'user', text: '用户的话', at: 400 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '用户的话');
  fake.emitTranscript({ role: 'assistant', text: '另一条独立定稿', at: 600 });
  await first.waitFor((frame) => frame.type === 'transcript' && frame.text === '另一条独立定稿');

  // Reconnect snapshot: live broadcasts were 5 frames, but the replay buffer
  // holds the 3 distinct lines (the run's draft versions collapsed into one).
  const second = await openAuthed(port);
  await second.waitFor((frame) => frame.type === 'transcript' && frame.text === '另一条独立定稿');
  const replayed = second.all.filter((frame) => frame.type === 'transcript');
  assert.deepEqual(replayed, [
    { type: 'transcript', role: 'assistant', text: '最终定稿字幕。', at: 500 },
    { type: 'transcript', role: 'user', text: '用户的话', at: 400 },
    { type: 'transcript', role: 'assistant', text: '另一条独立定稿', at: 600 },
  ], 'the three versions of run-draft collapse into ONE replay entry carrying the latest (final) text at the stable at');
  assert.equal(second.all.filter((frame) => frame.type === 'audio' || frame.type === 'audioEnd').length, 0);
  // The replay entries stay plain transcript frames (same shape as live pushes).
  for (const frame of replayed) {
    assert.deepEqual(Object.keys(frame).sort(), ['at', 'role', 'text', 'type'].sort());
  }
  first.close();
  second.close();
  await first.waitClose();
  await second.waitClose();
});

test('P2 gateway played receipts: turnId is optional and may be an empty string (still forwarded as a per-chunk receipt); a present non-string or over-long turnId is still rejected with bad-frame and never reaches the host', async () => {
  const { fake, port } = await makeGateway();
  const client = await openAuthed(port);
  client.send({ type: 'played', runId: 'run-1', chunkId: 'chunk-1' }); // turnId missing
  client.send({ type: 'played', runId: 'run-1', turnId: '', chunkId: 'chunk-2' }); // turnId empty (Android unknown)
  client.send({ type: 'played', runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-3' });
  client.send({ type: 'played', runId: 'run-1', turnId: 7, chunkId: 'chunk-4' }); // invalid → rejected
  await waitUntil(() => fake.state.playbackEvents.length === 3, 2000, 'three valid played receipts forwarded');
  assert.deepEqual(fake.state.playbackEvents[0], { kind: 'played', runId: 'run-1', turnId: '', chunkId: 'chunk-1' }, 'missing turnId is forwarded as an empty string (manager omits it from the MOSS frame)');
  assert.deepEqual(fake.state.playbackEvents[1], { kind: 'played', runId: 'run-1', turnId: '', chunkId: 'chunk-2' });
  assert.deepEqual(fake.state.playbackEvents[2], { kind: 'played', runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-3' });
  const error = await client.waitFor((entry) => entry.type === 'error' && entry.code === 'bad-frame');
  assert.equal(error.code, 'bad-frame');
  await delay(20);
  assert.equal(fake.state.playbackEvents.length, 3, 'a non-string turnId is still rejected');
  assert.equal(fake.state.playbackEvents.some((event) => event.chunkId === 'chunk-4'), false);
  client.close();
  await client.waitClose();
});

test('M-4 × H-1 scopeEnd 逐连接 dropped：慢连接丢过该 run 的块时，scopeEnd 音频帧就带 dropped>0（快连接无 dropped 也无 audioEnd）；随后的独立 audioEnd 仍带 dropped 并在发送时清除', () => {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokens().port,
    audioBackpressureBytes: 0,
    maxQueuedAudioChunks: 2,
    maxQueuedAudioEndFrames: 8,
    maxQueuedAudioBytes: 1_000_000,
  });
  activeGateways.push(gateway);
  gateway.attachHost(); // subscribe to the host hooks (incl. onRunAudioEnd) without binding sockets
  const slow = fakeConn(gateway);
  const fast = fakeConn(gateway);
  slow.ws.bufferedAmount = 10; // congested: its queue never flushes
  fast.ws.bufferedAmount = 0; // flushes immediately

  for (let i = 0; i < 5; i += 1) {
    gateway.broadcastAudio({ data: Buffer.alloc(2048, i), sampleRate: 24000, chunkId: `sc-${i}`, runId: 'run-scope-bp', turnId: 't', last: false });
  }
  // Scope-closing chunk from response.audio.done: last:false + scopeEnd:true.
  gateway.broadcastAudio({ data: Buffer.alloc(2048, 0x5a), sampleRate: 24000, chunkId: 'sc-final', runId: 'run-scope-bp', turnId: 't', last: false, scopeEnd: true });
  assert.ok(gateway.getStats().droppedAudioChunks >= 4, 'the slow connection shed audio chunks of the run');

  // Fast connection: clean scope end — scopeEnd:true on the last audio frame, NO dropped, NO audioEnd.
  const fastFrames = fast.sent.map((text) => JSON.parse(text));
  const fastScope = fastFrames.find((frame) => frame.type === 'audio' && frame.chunkId === 'sc-final');
  assert.equal(fastScope.scopeEnd, true);
  assert.equal(fastScope.last, false);
  assert.equal('dropped' in fastScope, false, 'a connection without drops gets no dropped field on the scope-closing frame');
  assert.equal(fastFrames.some((frame) => frame.type === 'audioEnd'), false, 'scopeEnd emits no audioEnd');

  // Slow connection: resume flushing. Its scope-closing frame already carries
  // the per-connection dropped count, and there is still no audioEnd (scopeEnd
  // is non-terminal).
  slow.ws.bufferedAmount = 0;
  gateway.shedAndFlush(slow.conn);
  const slowFrames = slow.sent.map((text) => JSON.parse(text));
  const slowScope = slowFrames.find((frame) => frame.type === 'audio' && frame.chunkId === 'sc-final');
  assert.equal(slowScope?.type, 'audio');
  assert.equal(slowScope.scopeEnd, true);
  assert.equal(slowScope.last, false);
  assert.ok(Number.isInteger(slowScope.dropped) && slowScope.dropped >= 1, `the scope-closing frame reports this connection's dropped chunks (got ${String(slowScope?.dropped)})`);
  assert.equal(slowFrames.some((frame) => frame.type === 'audioEnd'), false, 'still no audioEnd at scopeEnd');

  // True terminal: independent audioEnd via the host hook. Slow still gets
  // dropped>0 (counter was not consumed by the scope-closing frame), fast gets
  // the plain {type,runId}.
  fake.emitRunAudioEnd('run-scope-bp');
  const slowEnd = slow.sent.map((text) => JSON.parse(text)).filter((frame) => frame.type === 'audioEnd').at(-1);
  assert.equal(slowEnd?.runId, 'run-scope-bp');
  assert.equal(slowEnd.dropped, slowScope.dropped, 'the independent audioEnd repeats the dropped count');
  const fastEnd = fast.sent.map((text) => JSON.parse(text)).filter((frame) => frame.type === 'audioEnd').at(-1);
  assert.deepEqual(fastEnd, { type: 'audioEnd', runId: 'run-scope-bp' });
  // Counter cleared after the audioEnd was materialized: a later clean run has no dropped field.
  gateway.broadcastAudio({ data: Buffer.alloc(256, 1), sampleRate: 24000, chunkId: 'next-scope', runId: 'run-next-scope', turnId: 't', last: false, scopeEnd: true });
  const slowNext = slow.sent.map((text) => JSON.parse(text)).filter((frame) => frame.type === 'audio' && frame.chunkId === 'next-scope').at(-1);
  assert.equal(slowNext.scopeEnd, true);
  assert.equal('dropped' in slowNext, false, 'a later clean run has no dropped field');
  slow.conn.closed = true;
  fast.conn.closed = true;
  gateway.conns.delete(slow.conn);
  gateway.conns.delete(fast.conn);
});
