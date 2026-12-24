/**
 * fix-mute-ux host contract tests:
 *  - every tailored `state` frame carries the client-safe uplink summary
 *    `uplink:{selectedConnectionId,mode}` (ids + enum ONLY, no remote address /
 *    auth kind / labels);
 *  - selection changes are pushed to every connection, so a muted phone can show
 *    "本机已静音，但另一台设备仍在采集并上行" without polling diagnostics;
 *  - reconnect overlap: an OLDER same-token/same-address socket that has already
 *    been silent is retired from arbitration (closeReason 'superseded', graceful
 *    4001 close) while an actively streaming older socket is never touched;
 *  - M1: an older socket that is silent but only sends ping/diagnostics
 *    heartbeats (Android muted/idle cadence) is still online and never
 *    superseded; only a half-open one (no pong) is retired, bounded by the
 *    liveness probe timeout (~0.6 s) rather than the 5 s silent threshold;
 *  - M2: the stale check is re-run on inbound frames of the newer socket, so a
 *    half-open incumbent is retired within ~1 s of the reconnect streaming;
 *  - token liveness timeout closes a silent/half-open token socket (4002) but
 *    keeps a socket sending pings alive; loopback ticket connections are exempt.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import './helpers/mock-dsh.mjs';

const { RemoteGateway, issueAudioTicket } = await import('../src/gateway/server.ts');

const TOKEN_A = 'mlg_test_token_uplink_a_0123456789abcdefghijkl';
const TOKEN_B = 'mlg_test_token_uplink_b_0123456789abcdefghijkl';
const activeGateways = [];
const activeSockets = new Set();

afterEach(async () => {
  for (const ws of [...activeSockets]) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
  activeSockets.clear();
  for (const gateway of activeGateways.splice(0)) {
    try { await gateway.dispose(); } catch { /* ignore */ }
  }
});

function createFakeHost() {
  const state = { callState: 'attached', sentAudio: [], stateListeners: new Set() };
  const host = {
    getCallState: () => state.callState,
    sendAudioUp: (pcm) => {
      state.sentAudio.push(Buffer.from(pcm));
      return { accepted: true };
    },
    onAudioOut: () => () => {},
    onTranscript: () => () => {},
    onStateChange: (cb) => {
      state.stateListeners.add(cb);
      return () => state.stateListeners.delete(cb);
    },
    interrupt: () => {},
    mute: () => {},
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => ({}),
    onInteractionResolved: () => () => {},
    onInteractionNew: () => () => {},
  };
  return { host, state };
}

async function startGateway(options = {}) {
  const fake = createFakeHost();
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: {
      async verifyToken(token) {
        if (token === TOKEN_A) return { id: 'tok-a', tokenHash: 'hash-a', label: 'a', createdAt: 1 };
        if (token === TOKEN_B) return { id: 'tok-b', tokenHash: 'hash-b', label: 'b', createdAt: 1 };
        return undefined;
      },
    },
    ...options,
  });
  activeGateways.push(gateway);
  await gateway.start();
  return { gateway, fake, port: gateway.port };
}

function connectClient(port, token, protocols) {
  const ws = protocols === undefined
    ? new WebSocket(`ws://127.0.0.1:${port}/audio`, { headers: { Authorization: `Bearer ${token}` }, perMessageDeflate: false })
    : new WebSocket(`ws://127.0.0.1:${port}/audio`, protocols, { perMessageDeflate: false });
  activeSockets.add(ws);
  const all = [];
  const pending = [];
  const waiters = [];
  const closeWaiters = [];
  let closeInfo = null;
  ws.on('message', (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      frame = { type: '__nonjson__' };
    }
    all.push(frame);
    const at = waiters.findIndex((waiter) => waiter.predicate(frame));
    if (at >= 0) {
      const [waiter] = waiters.splice(at, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    pending.push(frame);
  });
  ws.on('close', (code, reason) => {
    closeInfo = { code, reason: reason.toString() };
    for (const waiter of closeWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(closeInfo);
    }
  });
  const waitFor = (predicate, waitMs = 3000, label = 'frame') => {
    const at = pending.findIndex(predicate);
    if (at >= 0) return Promise.resolve(pending.splice(at, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timeout waiting for ${label}; buffered=[${pending.map((f) => `${f.type}${f.uplink === undefined ? '' : `:${JSON.stringify(f.uplink)}`}`).join(', ')}]`));
      }, waitMs);
      waiters.push(waiter);
    });
  };
  const waitClosed = (waitMs = 3000) => {
    if (closeInfo !== null) return Promise.resolve(closeInfo);
    return new Promise((resolve, reject) => {
      const waiter = { resolve };
      waiter.timer = setTimeout(() => {
        const index = closeWaiters.indexOf(waiter);
        if (index >= 0) closeWaiters.splice(index, 1);
        reject(new Error('timeout waiting for socket close'));
      }, waitMs);
      closeWaiters.push(waiter);
    });
  };
  const client = {
    ws, all, pending, waitFor, waitClosed,
    get closeInfo() { return closeInfo; },
    send(frame) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame)); },
    close() { try { ws.close(); } catch { /* ignore */ } },
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 3000);
    ws.once('open', () => {
      clearTimeout(timer);
      waitFor((frame) => frame.type === 'state', 3000, 'state snapshot')
        .then((snapshot) => resolve({ ...client, snapshot, id: snapshot.connectionId }))
        .catch(reject);
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function makeSender(client) {
  let seq = 0;
  return { audio(pcm) { client.send({ type: 'audio', seq: seq++, data: pcm.toString('base64') }); } };
}

function tone(size = 1024, amplitude = 2000) {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset + 1 < size; offset += 2) {
    const sample = ((offset / 2) % 2 === 0) ? amplitude : -amplitude;
    buffer.writeInt16LE(sample, offset);
  }
  return buffer;
}

async function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await delay(10);
  }
}

function connDiag(gateway, id) {
  return gateway.getUplinkDiagnostics().connections.find((entry) => entry.id === id);
}

const UPLINK_KEYS = ['mode', 'selectedConnectionId'];

test('state frames carry only the client-safe uplink summary and push every selection change', async () => {
  const { gateway, fake, port } = await startGateway();
  const a = await connectClient(port, TOKEN_A);
  const b = await connectClient(port, TOKEN_B);

  // Snapshot shape: only id + mode enum inside `uplink`; no remote address / auth / device info.
  for (const client of [a, b]) {
    assert.deepEqual(Object.keys(client.snapshot.uplink).sort(), UPLINK_KEYS);
    assert.ok(['none', 'single', 'arbitrated'].includes(client.snapshot.uplink.mode));
    assert.equal(client.snapshot.uplink.selectedConnectionId, null);
    assert.equal(Object.hasOwn(client.snapshot, 'remote'), false);
    assert.equal(Object.hasOwn(client.snapshot, 'remoteAddress'), false);
    assert.equal(Object.hasOwn(client.snapshot, 'auth'), false);
    assert.equal(JSON.stringify(client.snapshot.uplink).includes('127.0.0.1'), false);
  }
  // A connected first (alone -> single); by the time B's snapshot is built both are unmuted.
  assert.equal(a.snapshot.uplink.mode, 'single');
  assert.equal(b.snapshot.uplink.mode, 'arbitrated');

  const sendA = makeSender(a);
  const sendB = makeSender(b);
  // A speaks alone -> confirmed and selected. B is still unmuted, so mode stays 'arbitrated'.
  for (let i = 0; i < 4; i += 1) sendA.audio(tone(1024, 2000));
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'A forwarded');
  const aLocal = await a.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === a.id && frame.uplink?.mode === 'arbitrated',
    3000, 'A sees itself as the selected source',
  );
  assert.equal(aLocal.uplink.selectedConnectionId, a.id);
  const bOther = await b.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === a.id && frame.uplink?.mode === 'arbitrated',
    3000, 'B sees the other connection as the selected source',
  );
  assert.notEqual(bOther.uplink.selectedConnectionId, b.id);
  assert.deepEqual(Object.keys(bOther.uplink).sort(), UPLINK_KEYS);
  assert.equal(bOther.connectionId, b.id);

  // B mutes itself: A becomes the unique unmuted connection -> mode 'single', source stays A.
  b.send({ type: 'mute', muted: true });
  const bMuted = await b.waitFor(
    (frame) => frame.type === 'state' && frame.muted === true && frame.uplink?.mode === 'single',
    3000, 'B muted state with mode single',
  );
  assert.equal(bMuted.uplink.selectedConnectionId, a.id);
  const aSingle = await a.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.mode === 'single' && frame.uplink?.selectedConnectionId === a.id,
    3000, 'A sees mode single with itself selected',
  );
  assert.equal(aSingle.explicitMuted, false);
  // This is the phone-muted / PC-still-uplinking case: B is muted, B's own connection id is not
  // the selected one, so the phone UI can show "本机已静音，但另一台设备仍在采集并上行".
  assert.equal(bMuted.explicitMuted, true);
  assert.notEqual(bMuted.uplink.selectedConnectionId, b.id);

  // A also mutes itself: nothing is unmuted -> mode 'none', no source.
  a.send({ type: 'mute', muted: true });
  const aNone = await a.waitFor(
    (frame) => frame.type === 'state' && frame.muted === true && frame.uplink?.mode === 'none',
    3000, 'A muted: nobody uplinks',
  );
  assert.equal(aNone.uplink.selectedConnectionId, null);
  const bNone = await b.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.mode === 'none',
    3000, 'B also sees mode none',
  );
  assert.equal(bNone.uplink.selectedConnectionId, null);

  // B unmutes: it becomes the unique unmuted connection and the selected source immediately.
  b.send({ type: 'mute', muted: false });
  const bLocal = await b.waitFor(
    (frame) => frame.type === 'state' && frame.muted === false && frame.uplink?.selectedConnectionId === b.id && frame.uplink?.mode === 'single',
    3000, 'B unmuted and selected as the unique source',
  );
  assert.equal(bLocal.explicitMuted, false);
  const aOther = await a.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === b.id && frame.uplink?.mode === 'single',
    3000, 'A sees B as the selected source',
  );
  assert.equal(aOther.uplink.selectedConnectionId, b.id);
  assert.deepEqual(Object.keys(aOther.uplink).sort(), UPLINK_KEYS);
  // Diagnostics agree with the wire summary.
  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.mode, 'single');
  assert.equal(connDiag(gateway, b.id).selected, true);
});

test('reconnect overlap: an idle older same-token socket is retired as superseded; the newer socket becomes the single source', async () => {
  const { gateway, fake, port } = await startGateway({ tokenLivenessSweepMs: 25, tokenSupersedeIdleMs: 60, tokenIdleTimeoutMs: 60_000 });
  const old = await connectClient(port, TOKEN_A);
  const oldSender = makeSender(old);
  oldSender.audio(tone(1024, 2000));
  await waitUntil(() => fake.state.sentAudio.length === 1, 2000, 'old socket forwarded as unique unmuted source');
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, old.id);
  assert.equal(gateway.getStats().tokenConnections, 1);

  // The phone's old socket went silent (half-open on the gateway). A reconnect on the same
  // token + same address authenticates while the old socket is still registered.
  await delay(120);
  const fresh = await connectClient(port, TOKEN_A);
  assert.equal(gateway.getStats().tokenConnections, 1, 'only the newer same-token socket remains active');
  const oldDiag = connDiag(gateway, old.id);
  assert.equal(oldDiag.open, false);
  assert.equal(oldDiag.closeReason, 'superseded');
  assert.equal(connDiag(gateway, fresh.id).open, true);
  const oldClosed = await old.waitClosed(3000);
  assert.equal(oldClosed.code, 4001, 'superseded socket is closed gracefully with app code 4001');
  // The newer socket was promoted immediately and receives a state frame pointing at itself.
  const promoted = await fresh.waitFor(
    (frame) => frame.type === 'state' && frame.uplink?.selectedConnectionId === fresh.id && frame.uplink?.mode === 'single',
    3000, 'fresh connection promoted to single source',
  );
  assert.equal(promoted.connectionId, fresh.id);
  // Its audio is forwarded right away.
  const freshSender = makeSender(fresh);
  freshSender.audio(tone(1024, 2600));
  await waitUntil(() => fake.state.sentAudio.length === 2, 2000, 'fresh socket audio forwarded');
  assert.deepEqual(fake.state.sentAudio[1], tone(1024, 2600));
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, fresh.id);
  assert.equal(gateway.getUplinkDiagnostics().arbitration.mode, 'single');
});

test('an actively streaming older socket sharing the token is never superseded by a newer one', async () => {
  const { gateway, fake, port } = await startGateway({ tokenLivenessSweepMs: 25, tokenSupersedeIdleMs: 300, tokenIdleTimeoutMs: 60_000 });
  const a = await connectClient(port, TOKEN_A);
  const sendA = makeSender(a);
  // A keeps streaming while B opens with the same token (two live devices sharing one token).
  const stream = setInterval(() => sendA.audio(tone(1024, 2100)), 15);
  try {
    await delay(120);
    const b = await connectClient(port, TOKEN_A);
    await delay(900);
    const diagA = connDiag(gateway, a.id);
    const diagB = connDiag(gateway, b.id);
    assert.equal(diagA.open, true, 'active older socket stays connected');
    assert.equal(diagB.open, true, 'newer socket stays connected too');
    assert.equal(gateway.getStats().tokenConnections, 2);
    assert.equal(diagA.closeReason, undefined);
    assert.equal(fake.state.sentAudio.length > 0, true);
  } finally {
    clearInterval(stream);
  }
});

test('M1: an older same-token socket that only sends ping/diagnostics heartbeats (no audio) stays online and is not superseded', async () => {
  // Default tuning: tokenSupersedeIdleMs 5000 (2.5x the 2 s diagnostics heartbeat),
  // tokenLivenessProbeTimeoutMs 600. The old socket sends NO audio at all.
  const { gateway, port } = await startGateway();
  const old = await connectClient(port, TOKEN_A);
  const heartbeats = setInterval(() => {
    old.send({ type: 'ping', t: Date.now() });
    old.send({
      type: 'client-diagnostics', schema: 'moss-concertante/client-diagnostics/v1', v: 1,
      final: false, at: Date.now(), uptimeMs: 1000, uplink: {}, capture: {},
    });
  }, 120);
  try {
    await delay(250);
    const fresh = await connectClient(port, TOKEN_A);
    // Wait past the OLD 1 s threshold and past several 600 ms probe timeouts.
    await delay(1500);
    assert.equal(connDiag(gateway, old.id).open, true, 'heartbeat-only older socket is still online');
    assert.equal(connDiag(gateway, fresh.id).open, true, 'newer same-token socket is online too');
    assert.equal(gateway.getStats().tokenConnections, 2, 'neither live silent socket was retired');
    assert.equal(old.closeInfo, null, 'older heartbeat-only socket received no close');
    assert.equal(connDiag(gateway, old.id).closeReason, undefined);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.unmutedConnections, 2);
  } finally {
    clearInterval(heartbeats);
  }
});

test('M2: a half-open older same-token socket is retired within ~1 s once the newer socket streams, whose audio is then forwarded', async () => {
  const { gateway, fake, port } = await startGateway();
  const old = await connectClient(port, TOKEN_A);
  const oldSender = makeSender(old);
  oldSender.audio(tone(1024, 2000));
  await waitUntil(() => fake.state.sentAudio.length === 1, 2000, 'old socket forwarded as unique unmuted source');
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, old.id);

  // Simulate a half-open old socket: it stops reading TCP entirely, so it can
  // neither process the gateway's ping nor answer pong, and sends no app frames.
  old.ws._socket.pause();
  const fresh = await connectClient(port, TOKEN_A);
  const freshSender = makeSender(fresh);
  const firstFrameAt = Date.now();
  const stream = setInterval(() => freshSender.audio(tone(1024, 2600)), 20);
  try {
    await waitUntil(() => {
      const diag = connDiag(gateway, old.id);
      return diag !== undefined && diag.open === false && diag.closeReason === 'superseded';
    }, 1500, 'half-open older socket retired after the liveness probe timeout');
    const retiredAfterMs = Date.now() - firstFrameAt;
    assert.ok(retiredAfterMs < 1300, `older socket retired within ~1 s (took ${retiredAfterMs} ms)`);
    assert.equal(gateway.getStats().tokenConnections, 1, 'only the newer socket remains active');
    await waitUntil(
      () => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === fresh.id,
      1000, 'fresh connection promoted to single source',
    );
    await waitUntil(
      () => fake.state.sentAudio.some((buf) => buf.equals(tone(1024, 2600))),
      1000, 'fresh prerolled/streaming audio forwarded after retirement',
    );
  } finally {
    clearInterval(stream);
    try { old.ws._socket.resume(); } catch { /* ignore */ }
  }
  const oldClosed = await old.waitClosed(3000);
  assert.equal(oldClosed.code, 4001, 'superseded socket is closed gracefully with app code 4001');
  assert.equal(connDiag(gateway, fresh.id).open, true);
});

test('token liveness: a silent token socket is closed (4002), a pinging one stays open, ticket sockets are exempt', async () => {
  const { gateway, port } = await startGateway({ tokenLivenessSweepMs: 20, tokenIdleTimeoutMs: 140, tokenSupersedeIdleMs: 0 });
  const silent = await connectClient(port, TOKEN_B);
  const silentClosed = await silent.waitClosed(3000);
  assert.equal(silentClosed.code, 4002, 'silent token socket closed with idle-timeout code');
  await waitUntil(() => {
    const diag = connDiag(gateway, silent.id);
    return diag !== undefined && diag.open === false && diag.closeReason === 'idle-timeout';
  }, 2000, 'idle-timeout recorded in diagnostics');
  assert.equal(silent.snapshot.uplink.mode, 'single');

  // A token socket that keeps sending application pings (like Android every 10 s, scaled here)
  // stays alive past the idle timeout.
  const pinger = await connectClient(port, TOKEN_A);
  const pings = setInterval(() => pinger.send({ type: 'ping', t: Date.now() }), 40);
  try {
    await delay(320);
    assert.equal(gateway.getStats().tokenConnections, 1, 'pinging token socket is still connected');
    assert.equal(connDiag(gateway, pinger.id).open, true);
    const pong = await pinger.waitFor((frame) => frame.type === 'pong', 1000, 'pong reply to ping');
    assert.equal(pong.type, 'pong');
  } finally {
    clearInterval(pings);
  }

  // Loopback desktop audio ticket connections are exempt from the token idle timeout.
  const ticket = issueAudioTicket();
  const desktop = await connectClient(port, null, ['moss-concertante.v1', `ticket.${ticket.ticket}`]);
  assert.equal(desktop.snapshot.connectionId, desktop.id);
  await delay(320);
  assert.equal(connDiag(gateway, desktop.id).open, true, 'silent ticket connection is not closed by the token idle timeout');
});
