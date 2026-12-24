// Final Host-side round: N1 (gateway client-diagnostics field contract:
// legacy negative lastRebuildGapMs overlap must never drop the whole frame;
// new non-negative lastRebuildOverlapMs; per-field sanitization) with a real
// gateway -> real manager -> diagnostics/<callId>.json path, M7 residual
// (manager->MOSS preroll 3000 ms aligned with Android, noConnection frames
// buffered, real Backoff reconnect window keeps every frame in order), and
// L4 residual (RPC recentTranscript user-turn revision fold).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { createMockDsh } from './helpers/mock-dsh.mjs';
import { startMockMoss } from './helpers/mock-moss-server.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { RemoteGateway } = await import('../src/gateway/server.ts');
const { ControlPlane } = await import('../src/rpc.ts');

const API_KEY = 'sk-test-host-review-123456';
const DIAG_SCHEMA = 'moss-concertante/client-diagnostics/v1';
const GATEWAY_TOKEN = 'mlg_final_host_token_0123456789abcdefghijklmnop';
const OWNER = { principal: { kind: 'owner' } };

async function waitUntil(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createFakeCtx(logger) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const effects = [];
  const ctx = {
    sessionController: {},
    workspaceRegistry: {},
    sessionQuery: {},
    tools: {},
    agents: {},
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) {
        return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined;
      },
      async describe(ref) {
        return credentials.has(String(ref)) ? { configured: true } : { configured: false };
      },
      async set(ref, value) { credentials.set(String(ref), value); },
      async unset(ref) { credentials.delete(String(ref)); },
    },
    connection: { rpc: { handle: () => () => {} } },
    logger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) { const disposer = fn(); effects.push(disposer); return () => {}; },
    fiber: {},
  };
  return { ctx, credentials, effects };
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.audioResult = true;
    this.audioCalls = 0;
    this.closeCalls = 0;
    this.sentFrames = [];
    this.closeGate = null;
    this.onCloseEntered = null;
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-final-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    if (typeof this.onCloseEntered === 'function') {
      const cb = this.onCloseEntered;
      this.onCloseEntered = null;
      cb();
    }
    if (this.closeGate) await this.closeGate;
    this.closeCalls += 1;
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  async sendAppend() {}
  sendDelegationCancel() { return true; }
  async submitToolResult(callId, output) { return { ok: true, callId, output }; }
  sendAudioFrame(frame) {
    if (this.audioResult !== true) return false;
    this.audioCalls += 1;
    this.sentFrames.push(Buffer.from(frame));
    return true;
  }
  async verifyVoice() { return { ok: true }; }
  sendPlaybackCompleted() { return true; }
  sendPlaybackRunCompleted() { return true; }
  sendPlaybackStopped() { return true; }
  getDiagnostics() {
    return { attempted: this.audioCalls, sentOk: this.audioCalls, state: this.state };
  }
}

/** Manager with an injected-clock FakeConnection (identical setup to host-review-fixes). */
async function setupManager(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-final-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const fake = createFakeCtx(logger);
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  let clock = 1000;
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger,
    now: () => clock,
    createToolRegistry: () => dsh.tools,
    playbackCompletedGraceMs: 60_000,
  });
  t.after(async () => {
    try { await manager.dispose(); } catch { /* ignore */ }
  });
  await manager.ensureReady();
  const snap = await manager.startCall();
  return { manager, store, conn, snap, logger, dsh };
}

function makeClientFrame(overrides = {}) {
  const { uplink, capture, ...rest } = overrides;
  return {
    type: 'client-diagnostics',
    schema: DIAG_SCHEMA,
    v: 1,
    final: false,
    at: 1710000000000,
    uptimeMs: 1000,
    ...rest,
    uplink: uplink ?? { capturedFrames: 1, sentOk: 1, lastSeq: 0, allocatedSeq: 0 },
    capture: capture ?? { phase: 'LIVE', active: true, framesProduced: 1 },
  };
}

/** Real RemoteGateway whose host is a real GlobalVoiceManager + JsonStore. */
async function setupGatewayE2E(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-final-gw-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const fake = createFakeCtx(logger);
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger,
    now: () => 1_700_000_000_000,
    createToolRegistry: () => dsh.tools,
    playbackCompletedGraceMs: 60_000,
  });
  await manager.ensureReady();
  const tokens = {
    async verifyToken(presented) {
      return presented === GATEWAY_TOKEN
        ? { id: 'tok-final', tokenHash: 'hash-final', label: 'final-host', createdAt: 1 }
        : undefined;
    },
  };
  const gateway = new RemoteGateway({ port: 0, host: manager, tokens });
  await gateway.start();
  t.after(async () => {
    try { await gateway.dispose(); } catch { /* ignore */ }
    try { await manager.dispose(); } catch { /* ignore */ }
  });
  return { manager, store, conn, gateway, dir };
}

async function openAuthedClient(t, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/audio`, {
    headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` },
  });
  const frames = [];
  ws.on('message', (data) => {
    try {
      frames.push(JSON.parse(data.toString('utf8')));
    } catch {
      /* ignore binary/non-JSON */
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('unexpected-response', (_request, response) => reject(new Error(`ws upgrade rejected: ${response.statusCode}`)));
  });
  t.after(() => {
    try { ws.terminate(); } catch { /* ignore */ }
  });
  const client = {
    ws,
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
  };
  await waitUntil(() => frames.some((frame) => frame.type === 'state'), 2000, 'gateway state snapshot');
  return client;
}

/* -------------------------------------------------------------------------- */
/* N1: client-diagnostics gateway contract (real gateway -> manager -> disk)   */
/* -------------------------------------------------------------------------- */

test('H4 E2E real gateway + real manager: global mute layer is inherited, survives explicit mute rules, and RPC state mirrors the gateway', async (t) => {
  const { manager, gateway } = await setupGatewayE2E(t);
  await manager.startCall();
  const a = await openAuthedClient(t, gateway.port);
  const b = await openAuthedClient(t, gateway.port);
  const latestState = (client) => [...client.frames].reverse().find((frame) => frame.type === 'state');
  const idA = latestState(a).connectionId;
  const idB = latestState(b).connectionId;
  const signal = new AbortController().signal;

  // A explicitly mutes over WS; the RPC state mirror reflects the same map.
  a.send({ type: 'mute', muted: true });
  await waitUntil(() => latestState(a)?.muted === true && latestState(a)?.explicitMuted === true, 2000, 'A explicit mute state');
  await waitUntil(async () => {
    const state = await manager.getState();
    return state.muted === false && state.mutedConnections?.[String(idA)] === true && state.mutedConnections?.[String(idB)] === false;
  }, 2000, 'RPC state mirrors A explicit mute');

  // Legacy RPC global mute: every current connection effective muted, and a
  // newly opened socket inherits the layer (explicitMuted:false).
  const muted = await manager.handleRpc('call.mute', { muted: true }, signal, OWNER);
  assert.equal(muted.ok, true);
  assert.equal(muted.value.muted, true);
  assert.equal(muted.value.scope, 'all');
  const c = await openAuthedClient(t, gateway.port);
  assert.equal(latestState(c).muted, true, 'new socket inherits global mute through state snapshot');
  assert.equal(latestState(c).globalMuted, true);
  assert.equal(latestState(c).explicitMuted, false);
  await waitUntil(async () => {
    const state = await manager.getState();
    return state.muted === true && state.globalMuted === true
      && state.mutedConnections?.[String(idA)] === true
      && state.mutedConnections?.[String(idB)] === true
      && state.mutedConnections?.[String(latestState(c).connectionId)] === true;
  }, 2000, 'RPC state mirrors global mute layer + inherited connection');
  assert.equal(gateway.getUplinkDiagnostics().globalMuted, true);

  // Global unmute clears only the layer: A's explicit mute survives; B and C
  // become effectively unmuted. RPC and gateway agree throughout.
  const unmuted = await manager.handleRpc('call.mute', { muted: false }, signal, OWNER);
  assert.equal(unmuted.ok, true);
  assert.equal(unmuted.value.muted, false);
  await waitUntil(() => latestState(a)?.globalMuted === false && latestState(b)?.globalMuted === false, 2000, 'global layer cleared broadcast');
  assert.equal(latestState(a).muted, true, 'A explicit mute survives global unmute');
  assert.equal(latestState(a).explicitMuted, true);
  assert.equal(latestState(b).muted, false);
  assert.equal(latestState(b).explicitMuted, false);
  await waitUntil(async () => {
    const state = await manager.getState();
    return state.muted === false && state.globalMuted === false
      && state.mutedConnections?.[String(idA)] === true
      && state.mutedConnections?.[String(idB)] === false
      && state.mutedConnections?.[String(latestState(c).connectionId)] === false;
  }, 2000, 'RPC state mirrors post-unmute effective mute map');
  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.globalMuted, false);
  assert.equal(diag.connections.find((entry) => entry.id === idA)?.muted, true);
  assert.equal(diag.connections.find((entry) => entry.id === idA)?.explicitMuted, true);
  assert.equal(diag.connections.find((entry) => entry.id === idB)?.muted, false);
});

test('N1 E2E: a legacy negative lastRebuildGapMs (-25) frame is accepted WHOLE by the real gateway and persisted to diagnostics/<callId>.json', async (t) => {
  const { manager, store, gateway } = await setupGatewayE2E(t);
  const snap = await manager.startCall();
  const client = await openAuthedClient(t, gateway.port);
  const at = 1_700_000_100_000;
  const uplink = {
    capturedFrames: 900, sentOk: 880, sentBytes: 563200, queueFrames: 0, queueMs: 0, maxQueueBytes: 0, queueAtDrop: 0,
    dropNotReady: 2, dropMuted: 0, dropNoSocket: 1, dropBackpressure: 3, dropEncodeError: 0, dropSendFalse: 0, dropQueueOverflow: 0,
    droppedOverflowMs: 0, droppedBackpressureMs: 60, droppedNotReadyMs: 40,
    prerollFrames: 4, prerollBytes: 2560, prerollFlushedFrames: 4, prerollDroppedFrames: 0, prerollCapacityMs: 3000,
    seqGapCount: 0, seqSkippedTotal: 0, lastSeq: 899, allocatedSeq: 899,
    reconnectCount: 1, connectionCount: 2, notReadyTotalMs: 40, maxNotReadyMs: 40,
  };
  const capture = {
    phase: 'LIVE', active: true, framesProduced: 900, samplesProduced: 720000, actualRate: 16000, overrunCount: 0,
    readCalls: 900, readZero: 0, readErrorsDeadObject: 0, readErrorsInvalidOperation: 0, readErrorsBadValue: 0, readErrorsOther: 0,
    readDtMaxMs: 88, readDtOver40: 3, readDtOver60: 1, readDtOver100: 0, readDtOver150: 0, frameIntervalMaxMs: 41, startToFirstFrameMs: 12,
    // A pure LEGACY client frame: only the signed gap (-25 = overlap) and no
    // lastRebuildOverlapMs key at all.
    rebuildCount: 2, retryCount: 0, lastRebuildGapMs: -25, cumulativeGapMs: 0,
    chunkerTailFlushedBytes: 0, chunkerDiscardedBytes: 0,
    bufferedNewDroppedFrames: 0, duplicateDroppedFrames: 2, duplicateDroppedMs: 40, newCandidateTimeouts: 1, unusableCandidateFrames: 0,
    overrunSuspected: 0,
  };
  client.send(makeClientFrame({ final: false, at, uptimeMs: 18300, uplink, capture }));

  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === at, 2000, 'negative-gap frame reached manager');
  const stateDiag = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.equal(stateDiag.capture.lastRebuildGapMs, -25, 'the negative (overlap) gap survives the gateway');
  assert.deepEqual(stateDiag.capture, capture, 'every capture field of the negative-gap frame is kept');
  assert.equal(Object.hasOwn(stateDiag.capture, 'lastRebuildOverlapMs'), false, 'the gateway does not invent the new field for a legacy frame');
  assert.deepEqual(stateDiag.uplink, uplink, 'every uplink field of the negative-gap frame is kept');

  const stopped = await manager.stopCall();
  assert.equal(stopped.stopped, true);
  const persisted = await store.readCallDiagnostics(snap.callId);
  assert.ok(persisted, 'diagnostics/<callId>.json was written at teardown');
  assert.equal(persisted.schema, 'moss-concertante/call-diagnostics/v1');
  assert.equal(persisted.callId, snap.callId);
  assert.deepEqual(persisted.clientDiagnostics.capture, capture, 'negative-gap capture evidence persisted to disk whole');
  assert.equal(persisted.clientDiagnostics.capture.lastRebuildGapMs, -25);
  assert.equal(Object.hasOwn(persisted.clientDiagnostics.capture, 'lastRebuildOverlapMs'), false);
  assert.equal(persisted.clientDiagnostics.capture.readDtMaxMs, 88);
  assert.equal(persisted.clientDiagnostics.capture.overrunCount, 0);
  assert.equal(persisted.clientDiagnostics.capture.rebuildCount, 2);
  assert.equal(persisted.clientDiagnostics.uplink.dropBackpressure, 3);
  assert.equal(persisted.clientDiagnostics.uplink.capturedFrames, 900);
  assert.equal(persisted.clientDiagnostics.final, false);
  assert.equal(client.frames.some((frame) => frame.type === 'error'), false, 'no bad-frame error for a legacy negative gap');
});

test('N1 E2E: one invalid field only drops itself — remaining evidence persists; bounds, new overlap field and old -1 sentinel behave', async (t) => {
  const { manager, store, gateway } = await setupGatewayE2E(t);
  const snap = await manager.startCall();
  const client = await openAuthedClient(t, gateway.port);

  // Frame A: several invalid / out-of-range known fields mixed with valid evidence.
  const atA = 1_700_000_200_000;
  client.send(makeClientFrame({
    final: false,
    at: atA,
    uptimeMs: 2000,
    uplink: {
      capturedFrames: 1234, sentOk: 1200, dropBackpressure: 7, lastSeq: 1233, allocatedSeq: -1,
      seqGapCount: -3, queueMs: 12.5, sentBytes: 'bad', unknownExtra: 99,
    },
    capture: {
      phase: 'LIVE', active: true, framesProduced: 1234, overrunCount: -1, readDtMaxMs: 77, readDtOver150: 2,
      rebuildCount: 3, lastRebuildGapMs: -25, lastRebuildOverlapMs: 25, cumulativeGapMs: 0,
      bufferedNewDroppedFrames: 'x', unusableCandidateFrames: -1, overrunSuspected: 1, newCandidateTimeouts: 3,
    },
  }));
  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === atA, 2000, 'per-field frame reached manager');
  const stateA = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.deepEqual(stateA.uplink, {
    capturedFrames: 1234, sentOk: 1200, dropBackpressure: 7, lastSeq: 1233, allocatedSeq: -1,
  }, 'valid uplink fields survive invalid neighbours; invalid ones only drop themselves');
  assert.equal(stateA.capture.phase, 'LIVE');
  assert.equal(stateA.capture.active, true);
  assert.equal(stateA.capture.framesProduced, 1234);
  assert.equal(stateA.capture.overrunCount, -1, 'the legitimate -1 sentinel is kept');
  assert.equal(stateA.capture.readDtMaxMs, 77);
  assert.equal(stateA.capture.readDtOver150, 2);
  assert.equal(stateA.capture.rebuildCount, 3);
  assert.equal(stateA.capture.lastRebuildGapMs, -25);
  assert.equal(stateA.capture.lastRebuildOverlapMs, 25);
  assert.equal(stateA.capture.overrunSuspected, 1);
  assert.equal(stateA.capture.newCandidateTimeouts, 3);
  for (const key of ['seqGapCount', 'queueMs', 'sentBytes', 'unknownExtra']) {
    assert.equal(Object.hasOwn(stateA.uplink, key), false, `uplink.${key} is not stored`);
  }
  for (const key of ['bufferedNewDroppedFrames', 'unusableCandidateFrames']) {
    assert.equal(Object.hasOwn(stateA.capture, key), false, `capture.${key} is not stored`);
  }

  // Persist exactly that sanitized frame: stop now (teardown writes the final snapshot).
  assert.equal((await manager.stopCall()).stopped, true);
  const persistedA = await store.readCallDiagnostics(snap.callId);
  assert.ok(persistedA);
  assert.deepEqual(persistedA.clientDiagnostics.uplink, stateA.uplink);
  assert.deepEqual(persistedA.clientDiagnostics.capture, stateA.capture, 'the single-bad-field frame is persisted with all its valid evidence intact');
  assert.equal(persistedA.clientDiagnostics.capture.lastRebuildGapMs, -25);
  assert.equal(persistedA.clientDiagnostics.capture.lastRebuildOverlapMs, 25);
  assert.equal(persistedA.clientDiagnostics.capture.readDtMaxMs, 77);

  // Second call: new-client contract + old-client -1 sentinel + frame-level rejects.
  const snap2 = await manager.startCall();
  const atB = atA + 1000;
  client.send(makeClientFrame({
    final: false, at: atB, uptimeMs: 3000,
    uplink: { capturedFrames: 10, sentOk: 9 },
    capture: { phase: 'LIVE', active: true, framesProduced: 10, lastRebuildGapMs: -1, lastRebuildOverlapMs: 25 },
  }));
  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === atB, 2000, 'overlap frame reached manager');
  let got = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.equal(got.capture.lastRebuildGapMs, -1);
  assert.equal(got.capture.lastRebuildOverlapMs, 25);
  assert.equal(got.capture.framesProduced, 10);

  const atC = atA + 2000;
  client.send(makeClientFrame({
    final: true, at: atC, uptimeMs: 4000,
    uplink: { capturedFrames: 20, sentOk: 19, lastSeq: 19, allocatedSeq: 19 },
    capture: { phase: 'STOPPED', active: false, framesProduced: 20, lastRebuildGapMs: -1 },
  }));
  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === atC, 2000, 'old-client -1 frame reached manager');
  got = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.equal(got.final, true);
  assert.equal(got.capture.phase, 'STOPPED');
  assert.equal(got.capture.lastRebuildGapMs, -1, 'old client -1 sentinel is accepted as-is');
  assert.equal(Object.hasOwn(got.capture, 'lastRebuildOverlapMs'), false, 'absent new field is not invented for old clients');

  // Boundary values: floor -60000 is accepted; below the floor only drops the field.
  const atD = atA + 3000;
  client.send(makeClientFrame({
    final: false, at: atD, uptimeMs: 5000, uplink: { capturedFrames: 21 },
    capture: { phase: 'LIVE', active: true, lastRebuildGapMs: -60000, lastRebuildOverlapMs: 60000 },
  }));
  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === atD, 2000, 'floor frame reached manager');
  got = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.equal(got.capture.lastRebuildGapMs, -60000);
  assert.equal(got.capture.lastRebuildOverlapMs, 60000);

  const atE = atA + 4000;
  client.send(makeClientFrame({
    final: false, at: atE, uptimeMs: 6000, uplink: { capturedFrames: 22 },
    capture: { phase: 'LIVE', active: true, framesProduced: 22, lastRebuildGapMs: -60001, lastRebuildOverlapMs: -1 },
  }));
  await waitUntil(async () => (await manager.getState()).diagnostics.clientDiagnostics?.at === atE, 2000, 'below-floor frame reached manager');
  got = (await manager.getState()).diagnostics.clientDiagnostics;
  assert.equal(got.capture.framesProduced, 22, 'out-of-range gap/overlap do not drop the frame');
  assert.equal(Object.hasOwn(got.capture, 'lastRebuildGapMs'), false, 'gap below -60000 only drops that field');
  assert.equal(Object.hasOwn(got.capture, 'lastRebuildOverlapMs'), false, 'negative overlap only drops that field');

  // Frame-level malformed envelopes stay silently ignored (no error, no overwrite).
  const beforeBad = JSON.stringify((await manager.getState()).diagnostics.clientDiagnostics);
  client.send({ ...makeClientFrame({ at: atE + 1 }), schema: 'wrong' });
  client.send({ ...makeClientFrame({ at: atE + 2 }), v: 2 });
  client.send({ ...makeClientFrame({ at: atE + 3 }), final: 'yes' });
  client.send({ ...makeClientFrame({ at: atE + 4 }), uptimeMs: -1 });
  client.send({ ...makeClientFrame({ at: atE + 5 }), uplink: null });
  client.send({ ...makeClientFrame({ at: atE + 6 }), capture: [] });
  client.send({ type: 'client-diagnostics' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(JSON.stringify((await manager.getState()).diagnostics.clientDiagnostics), beforeBad, 'malformed envelopes never overwrite the stored report');
  assert.equal(client.frames.some((frame) => frame.type === 'error'), false, 'client-diagnostics never replies with bad-frame');

  assert.equal((await manager.stopCall()).stopped, true);
  const persistedFinal = await store.readCallDiagnostics(snap2.callId);
  assert.ok(persistedFinal);
  assert.equal(persistedFinal.clientDiagnostics.at, atE);
  assert.equal(persistedFinal.clientDiagnostics.capture.framesProduced, 22);
  assert.equal(Object.hasOwn(persistedFinal.clientDiagnostics.capture, 'lastRebuildGapMs'), false);
});

/* -------------------------------------------------------------------------- */
/* M7 residual: 3000 ms real-audio preroll + noConnection + real Backoff       */
/* -------------------------------------------------------------------------- */

test('M7 final (injected clock): 3000 ms preroll keeps the newest real frames FIFO, live frames never overtake the backlog, and noConnection frames join the same preroll', async (t) => {
  const { manager, conn } = await setupManager(t);
  conn.audioResult = false;
  const frames = [];
  for (let i = 0; i < 220; i += 1) {
    const b = Buffer.alloc(640);
    b.fill((i % 250) + 1); // every frame has real non-zero PCM content
    b.writeUInt32LE(i, 0);
    frames.push(b);
    const result = manager.sendAudioUp(b);
    assert.deepEqual(result, { accepted: false, reason: 'connectionReturnedFalse' });
  }
  let diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.preroll.maxMs, 3000, 'preroll covers the worst reconnect window (Android alignment: 3000 ms)');
  assert.equal(diag.preroll.maxBytes, 96000);
  assert.equal(diag.preroll.maxFrames, 300);
  assert.equal(diag.preroll.enqueuedFrames, 220);
  assert.equal(diag.preroll.pendingFrames, 150, '150 x 20 ms = 3000 ms buffered');
  assert.equal(diag.preroll.pendingBytes, 96000);
  assert.equal(diag.preroll.droppedOverflowFrames, 70, 'oldest frames beyond capacity are evicted and counted');
  assert.equal(diag.preroll.droppedOverflowBytes, 44800);
  assert.equal(diag.dropped.connectionReturnedFalse, 220);
  assert.equal(conn.audioCalls, 0);

  // Socket accepts again while the backlog is pending: a new live frame must
  // first drain the FIFO in order, then go out itself — never overtake it.
  conn.audioResult = true;
  const live = Buffer.alloc(640);
  live.fill(0x5c);
  live.writeUInt32LE(9999, 0);
  assert.deepEqual(manager.sendAudioUp(live), { accepted: true });
  assert.equal(conn.sentFrames.length, 151);
  assert.deepEqual(conn.sentFrames.slice(0, 150), frames.slice(70), 'newest 3000 ms of REAL audio replayed FIFO, byte-for-byte');
  assert.deepEqual(conn.sentFrames[150], live, 'live frame is sent only after the whole preroll backlog');
  assert.equal(conn.sentFrames.every((b) => !b.every((x) => x === 0)), true, 'no zero/silence frame is ever synthesized');
  diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.preroll.pendingFrames, 0);
  assert.equal(diag.preroll.flushedFrames, 150);
  assert.equal(diag.preroll.flushedBytes, 96000);
  assert.equal(diag.sentOk, 151);
  assert.equal(diag.preroll.droppedOverflowFrames, 70, 'new live frames do not create extra overflow');

  // --- noConnection branch: during teardown the hub has no connection object
  // while the call record still exists; a real frame must enter the preroll,
  // not vanish. Hold conn.close() open to observe that window deterministically.
  let signalCloseEntered;
  const closeEntered = new Promise((resolve) => { signalCloseEntered = resolve; });
  let releaseClose;
  conn.closeGate = new Promise((resolve) => { releaseClose = resolve; });
  conn.onCloseEntered = () => signalCloseEntered();
  const stopPromise = manager.stopCall();
  await closeEntered;
  const before = (await manager.getState()).diagnostics.uplink;
  const duringFrame = Buffer.alloc(640);
  duringFrame.fill(0x42);
  duringFrame.writeUInt32LE(424242, 0);
  assert.deepEqual(manager.sendAudioUp(duringFrame), { accepted: false, reason: 'noConnection' });
  assert.deepEqual(manager.sendAudioUp('not-a-buffer'), { accepted: false, reason: 'invalidFrame' }, 'invalid frames are never buffered');
  const during = (await manager.getState()).diagnostics.uplink;
  assert.equal(during.dropped.noConnection, before.dropped.noConnection + 1);
  assert.equal(during.preroll.pendingFrames, 1, 'the noConnection real frame is queued in the same 3000 ms preroll');
  assert.equal(during.preroll.pendingBytes, 640);
  assert.equal(during.preroll.enqueuedFrames, before.preroll.enqueuedFrames + 1);
  assert.equal(during.dropped.invalidFrame, before.dropped.invalidFrame + 1);
  releaseClose();
  await stopPromise;
  const afterStop = (await manager.getState()).diagnostics.uplink;
  assert.equal(afterStop.preroll.pendingFrames, 0, 'teardown drops preroll that never found a re-attach');
});

test('M7 final (real Backoff, real MossConnection): the 1s+ reconnect window loses no real frame, delivers every frame in order, and leaves a 0 ms audio hole (< 400 ms)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-final-real-'));
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const mock = await startMockMoss({ port: 0, apiKey: API_KEY, pingIntervalMs: 0 });
  let manager = null;
  t.after(async () => {
    try { if (manager) await manager.dispose(); } catch { /* ignore */ }
    try { await mock.close(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const fake = createFakeCtx(logger);
  const store = new JsonStore({ dataDir: dir });
  manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    mossUrl: mock.url,
    mossModel: 'moss-live-1.0',
    // Real default initialBackoffMs = 1000 ms (MOSS_DEFAULT_TIMING), real
    // exponential Backoff/reconnect code path; only heartbeat is disabled.
    mossTiming: {
      heartbeatIntervalMs: 0,
      connectTimeoutMs: 3000,
      attachTimeoutMs: 3000,
      configureTimeoutMs: 3000,
      closeTimeoutMs: 1000,
    },
    logger,
    createToolRegistry: () => dsh.tools,
    playbackCompletedGraceMs: 60_000,
  });
  await manager.ensureReady();
  const snap = await manager.startCall();
  assert.ok(snap.state === 'attached' || snap.state === 'paused', `call started (${snap.state})`);
  assert.equal(mock.state.connections.length, 1);

  // Drop the server side abruptly: real connection schedules reconnect with
  // the real 1000 ms initial backoff + WS handshake + attach.
  const droppedAt = Date.now();
  assert.equal(mock.dropActive(), 1);
  await waitUntil(() => manager.getCallState() === 'reconnecting', 3000, 'connection reports reconnecting');

  const sent = [];
  const refusedAt = [];
  const acceptedAt = [];
  for (let i = 0; i < 90; i += 1) {
    const b = Buffer.alloc(640);
    b.fill(0x21);
    b.writeUInt32LE(i, 0);
    b.writeUInt32LE((i ^ 0x5a5a5a5a) >>> 0, 4);
    const result = manager.sendAudioUp(b);
    sent.push(b);
    if (result.accepted === true) acceptedAt.push(Date.now());
    else refusedAt.push({ i, reason: result.reason, at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await waitUntil(() => ['attached', 'paused'].includes(manager.getCallState()), 4000, 'reattached after real backoff');
  await waitUntil(() => {
    const count = mock.state.connections.reduce((sum, c) => sum + c.binaries.length, 0);
    return count >= sent.length;
  }, 3000, 'all frames received by mock MOSS');
  const binaries = mock.state.connections.flatMap((c) => c.binaries);
  assert.equal(binaries.length, sent.length, `all ${sent.length} frames reached MOSS (none evicted by a 600 ms cap)`);
  const receivedIds = binaries.map((b) => b.pcm.readUInt32LE(0));
  assert.deepEqual(receivedIds, sent.map((_, i) => i), 'frames arrive in exact original order across the reconnect');
  for (let i = 0; i < sent.length; i += 1) {
    assert.equal(Buffer.compare(binaries[i].pcm, sent[i]), 0, `frame ${i} payload is byte-identical real PCM16`);
  }
  assert.equal(binaries.every((b) => !b.pcm.every((x) => x === 0)), true, 'no zero/silence frames synthesized');
  let maxMissingFrames = 0;
  for (let i = 1; i < receivedIds.length; i += 1) {
    maxMissingFrames = Math.max(maxMissingFrames, receivedIds[i] - receivedIds[i - 1] - 1);
  }
  const maxAudioHoleMs = maxMissingFrames * 20;
  assert.equal(maxMissingFrames, 0, 'the replayed sequence is contiguous 20 ms frames');
  assert.ok(maxAudioHoleMs < 400, `largest audio hole in MOSS input is ${maxAudioHoleMs} ms (< 400 ms)`);

  // Prove the window really was longer than the old 600 ms capacity and that
  // the real initial backoff (>= 1000 ms) was in effect.
  assert.ok(refusedAt.length > 0 && acceptedAt.length > 0, 'frames were refused during reconnect and accepted after re-attach');
  assert.equal(refusedAt.every((r) => r.reason === 'connectionReturnedFalse'), true, 'only reconnect refusal buffered frames');
  // Measure from the actual drop (the instant the socket was gone and frames
  // started being refused), not from when waitUntil() finally observed
  // `reconnecting`: close detection/polling can eat several hundred ms there
  // and make a real ~1 s reconnect window look like <600 ms (false failure).
  const refusedSpanMs = refusedAt.at(-1).at - droppedAt + 20;
  assert.ok(refusedSpanMs > 1000, `refused window spanned ${refusedSpanMs} ms — longer than the real 1s initial backoff`);
  assert.ok(refusedSpanMs > 600, `refused real audio window (${refusedSpanMs} ms) exceeds the old 600 ms preroll bound`);
  assert.ok(Date.now() - droppedAt >= 1000, 'real Backoff delayed the reconnect by at least the 1000 ms initial delay');

  const diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.in, sent.length);
  assert.equal(diag.sentOk, sent.length, 'every frame was either replayed from preroll or sent live');
  assert.equal(diag.dropped.connectionReturnedFalse, refusedAt.length);
  assert.equal(diag.preroll.maxMs, 3000);
  assert.equal(diag.preroll.maxBytes, 96000);
  assert.equal(diag.preroll.maxFrames, 300);
  assert.equal(diag.preroll.pendingFrames, 0);
  assert.equal(diag.preroll.pendingBytes, 0);
  assert.equal(diag.preroll.droppedOverflowFrames, 0, 'nothing overflowed the 3000 ms capacity');
  assert.equal(diag.preroll.droppedOverflowBytes, 0);
  assert.equal(diag.preroll.flushedFrames, refusedAt.length, 'all refused frames were replayed after re-attach');
  assert.equal(diag.preroll.flushedBytes, refusedAt.length * 640);
  await manager.stopCall();
});

/* -------------------------------------------------------------------------- */
/* L4 residual: RPC recentTranscript user turn revision fold                   */
/* -------------------------------------------------------------------------- */

test('L4 final: RPC recentTranscript user turns keep the highest revision (equal/missing → later wins), matching store.readTranscript', () => {
  let listener = null;
  const stubManager = {
    onTranscript(cb) {
      listener = cb;
      return () => { listener = null; };
    },
    listTokens: async () => ({ tokens: [] }),
    createToken: async () => ({}),
  };
  const plane = new ControlPlane(stubManager, { transcriptLimit: 10 });
  try {
    const emit = (line) => listener(line);
    const rows = () => plane.getRecentTranscript().map((entry) => [entry.turn, entry.text, entry.revision ?? null]);

    // Live caption at rev 2, then a late revision-1 line must NOT roll it back.
    emit({ role: 'user', turn: '1:1', text: 'rev2 confirmed', at: 10, revision: 2 });
    emit({ role: 'user', turn: '1:1', text: 'late rev1 stale', at: 11, revision: 1 });
    emit({ role: 'user', turn: '1:1', text: 'late rev0 stale', at: 12, revision: 0 });
    assert.deepEqual(rows(), [['1:1', 'rev2 confirmed', 2]], 'a late lower-revision line never overwrites the live RPC caption');

    // Equal revisions: the later-arriving line wins (tie-breaker).
    emit({ role: 'user', turn: '1:1', text: 'rev2 tie later', at: 13, revision: 2 });
    assert.deepEqual(rows(), [['1:1', 'rev2 tie later', 2]]);

    // Higher revision always wins regardless of arrival order.
    emit({ role: 'user', turn: '1:3', text: 'rev1', at: 20, revision: 1 });
    emit({ role: 'user', turn: '1:3', text: 'rev3', at: 21, revision: 3 });
    emit({ role: 'user', turn: '1:3', text: 'rev2 late', at: 22, revision: 2 });
    assert.deepEqual(rows().find((r) => r[0] === '1:3'), ['1:3', 'rev3', 3]);

    // Missing revision on the incoming line: later wins (same as store fold).
    emit({ role: 'user', turn: '1:2', text: 'rev5', at: 30, revision: 5 });
    emit({ role: 'user', turn: '1:2', text: 'no-revision later', at: 31 });
    assert.deepEqual(rows().find((r) => r[0] === '1:2'), ['1:2', 'no-revision later', null]);

    // Every turn still occupies exactly one row, original position kept.
    assert.deepEqual(rows().map((r) => r[0]), ['1:1', '1:3', '1:2']);
    assert.equal(plane.getRecentTranscript().length, 3, 'no extra rows are created by revisions or stale lines');

    // A fresh higher revision after the missing-revision row wins again.
    emit({ role: 'user', turn: '1:2', text: 'rev6 after unknown', at: 32, revision: 6 });
    assert.deepEqual(rows().find((r) => r[0] === '1:2'), ['1:2', 'rev6 after unknown', 6]);
  } finally {
    plane.dispose();
  }
});
