/**
 * Desktop Web client: per-connection mute + microphone constraint verification.
 *
 * Pure rules live in client/mute.ts and client/audio.ts; the orchestration test
 * drives the real createDesktopAudio() with fake browser audio APIs and a fake
 * WebSocket, mirroring test/desktop-audio.test.mjs.
 *
 * Run with: `node --test client/__tests__/desktop-mute-aec.test.mjs`
 */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import {
  CAPTURE_AUDIO_CONSTRAINTS,
  CAPTURE_EFFECT_CONSTRAINTS,
  applyLocalMuteChange,
  createDesktopAudio,
  evaluateCaptureConstraints,
  isUplinkMuted,
  muteFrameForOpen,
  onLocalMuteChange,
  PING_INTERVAL_MS,
  readBooleanField,
  readConnectionMuteReport,
  readConnectionMuted,
  readConnectionUplinkReport,
  resolveConnectionMute,
  uplinkSourceRole,
} from '../audio.ts';

async function waitUntil(predicate, timeoutMs = 2500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await delay(5);
  }
}

/* -------------------------------------------------------------------------- */
/* Pure mute rules                                                             */
/* -------------------------------------------------------------------------- */

test('mute normalize: state frames read only this connection top-level boolean muted', () => {
  assert.equal(readConnectionMuted({ type: 'state', state: 'attached', muted: true }), true);
  assert.equal(readConnectionMuted({ type: 'state', state: 'attached', muted: false }), false);
  // RPC-like snapshots (no transport type) use the same field reader.
  assert.equal(readConnectionMuted({ muted: true }), true);
  // Old Hosts omit the per-connection field: null means "keep local state",
  // never fall back to a legacy/global flag nested elsewhere in the frame.
  assert.equal(readConnectionMuted({ type: 'state', state: 'attached' }), null);
  assert.equal(readConnectionMuted({ type: 'state', state: 'attached', call: { muted: true } }), null);
  assert.equal(readConnectionMuted({ state: 'attached', mutedConnections: { 7: true } }), null);
  // Wrong types must not be coerced.
  for (const bad of [undefined, null, 0, 1, 'true', 'false', {}, []]) {
    assert.equal(readConnectionMuted({ type: 'state', muted: bad }), null);
    assert.equal(readBooleanField(bad), null);
  }
  // Other frame types are never treated as mute state.
  assert.equal(readConnectionMuted({ type: 'audio', muted: true }), null);
  assert.equal(readConnectionMuted({ type: 'pong', muted: false }), null);
  assert.equal(readConnectionMuted(null), null);
  assert.equal(readConnectionMuted('state'), null);
  assert.equal(readConnectionMuted([]), null);
});

test('mute open policy: never emits muted:false on socket open; re-asserts only an explicit local mute', () => {
  // Fresh connection, locally unmuted: nothing is sent on open.
  assert.equal(muteFrameForOpen({ muted: false, pending: null }), null);
  // An explicit unmute toggled while offline is also NOT replayed on open:
  // on an older Host that would clear another connection's mute.
  assert.equal(muteFrameForOpen({ muted: false, pending: false }), null);
  // Explicit local mute (synced or awaiting confirmation) is re-asserted true.
  assert.deepEqual(muteFrameForOpen({ muted: true, pending: true }), { muted: true });
  assert.deepEqual(muteFrameForOpen({ muted: true, pending: null }), { muted: true });
  // A local toggle is the only thing that creates pending state.
  assert.deepEqual(onLocalMuteChange(true), { muted: true, pending: true });
  assert.deepEqual(onLocalMuteChange(false), { muted: false, pending: false });
});

test('mute report: explicitMuted, effective muted and globalMuted are read separately; legacy frames fall back to muted', () => {
  assert.deepEqual(
    readConnectionMuteReport({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: false, globalMuted: true }),
    { explicitMuted: false, effectiveMuted: true, globalMuted: true },
  );
  assert.deepEqual(
    readConnectionMuteReport({ type: 'state', state: 'attached', connectionId: 7, muted: false, explicitMuted: true, globalMuted: false }),
    { explicitMuted: true, effectiveMuted: false, globalMuted: false },
  );
  // Older per-connection Host: only `muted` (then this connection's explicit value).
  assert.deepEqual(
    readConnectionMuteReport({ type: 'state', state: 'attached', muted: true }),
    { explicitMuted: null, effectiveMuted: true, globalMuted: null },
  );
  // Old Host: no mute field at all -> null ("keep local state").
  assert.equal(readConnectionMuteReport({ type: 'state', state: 'attached' }), null);
  assert.equal(readConnectionMuteReport({ type: 'state', state: 'attached', call: { muted: true } }), null);
  assert.equal(readConnectionMuteReport({ type: 'state', state: 'attached', mutedConnections: { 7: true } }), null);
  // Wrong types are "not reported", never coerced.
  for (const bad of [undefined, null, 0, 1, 'true', 'false', {}, []]) {
    assert.equal(readConnectionMuteReport({ type: 'state', explicitMuted: bad, globalMuted: bad }), null);
    assert.equal(readConnectionMuteReport({ type: 'state', explicitMuted: bad, muted: true, globalMuted: bad }).explicitMuted, null);
  }
  // Other frame types and non-objects are never treated as mute state.
  assert.equal(readConnectionMuteReport({ type: 'audio', muted: true, explicitMuted: false, globalMuted: true }), null);
  assert.equal(readConnectionMuteReport({ type: 'pong', muted: false }), null);
  assert.equal(readConnectionMuteReport(null), null);
  assert.equal(readConnectionMuteReport('state'), null);
  assert.equal(readConnectionMuteReport([]), null);
});

test('mute two layers: explicitMuted drives the UI switch, effective muted drives the uplink gate, globalMuted drives the hint', () => {
  const idle = { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false };
  // New Host with the global layer active and this connection explicitly unmuted:
  // the local switch/UI stays unmuted, but the effective gate closes and the hint shows.
  const frame = readConnectionMuteReport({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: false, globalMuted: true });
  const globalActive = resolveConnectionMute(idle, frame);
  assert.deepEqual(globalActive, { muted: false, pending: null, hostEffectiveMuted: true, globalMuted: true });
  assert.equal(globalActive.muted, false, 'global layer must never flip the explicit local switch/UI');
  assert.equal(isUplinkMuted(globalActive), true, 'effective Host mute closes the local uplink gate');
  // Already in sync: identity preserved (no needless UI notifications).
  assert.equal(resolveConnectionMute(globalActive, frame), globalActive);
  // Global layer cleared by the Host: gate opens automatically, switch stays unmuted.
  assert.deepEqual(
    resolveConnectionMute(globalActive, { explicitMuted: false, effectiveMuted: false, globalMuted: false }),
    { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false },
  );
  // Explicit local mute under an active global layer: both flags visible, UI shows muted.
  const bothMuted = resolveConnectionMute(idle, { explicitMuted: true, effectiveMuted: true, globalMuted: true });
  assert.deepEqual(bothMuted, { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: true });
  // No global layer, Host-initiated explicit mute of this connection.
  const explicitOnly = resolveConnectionMute(idle, { explicitMuted: true, effectiveMuted: true, globalMuted: false });
  assert.deepEqual(explicitOnly, { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false });
  // A frame without muted/explicitMuted keeps the local state; a globalMuted-only
  // frame reports no explicit/effective value and therefore also changes nothing.
  assert.equal(resolveConnectionMute(bothMuted, { explicitMuted: null, effectiveMuted: null, globalMuted: false }), bothMuted);
  assert.equal(resolveConnectionMute(bothMuted, { explicitMuted: null, effectiveMuted: null, globalMuted: true }), bothMuted);
});

test('mute optimistic unmute: only explicit muted/pending change, the Host effective gate is never overridden locally', () => {
  // Host reports this connection explicitly muted (effective muted=true) while
  // the global layer is also active.
  const confirmed = { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: true };
  const optimistic = applyLocalMuteChange(confirmed, false);
  assert.deepEqual(optimistic, { muted: false, pending: false, hostEffectiveMuted: true, globalMuted: true });
  assert.equal(isUplinkMuted(optimistic), true, 'optimistic unmute must not open the effective gate before the Host confirms');
  // Even without the global layer an explicit mute is mirrored in effective muted
  // by the Host, so the gate waits for the matching state frame.
  const explicitOnly = { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false };
  const optimisticLocal = applyLocalMuteChange(explicitOnly, false);
  assert.deepEqual(optimisticLocal, { muted: false, pending: false, hostEffectiveMuted: true, globalMuted: false });
  assert.equal(isUplinkMuted(optimisticLocal), true);
  // Before any Host state reports an effective mute the local switch alone gates uplink.
  const localOnly = applyLocalMuteChange({ muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false }, true);
  assert.deepEqual(localOnly, { muted: true, pending: true, hostEffectiveMuted: false, globalMuted: false });
  assert.equal(isUplinkMuted(localOnly), true);
  const localUnmute = applyLocalMuteChange(localOnly, false);
  assert.deepEqual(localUnmute, { muted: false, pending: false, hostEffectiveMuted: false, globalMuted: false });
  assert.equal(isUplinkMuted(localUnmute), false);
  // Redundant toggle to the agreed value creates no pending expectation / no new object.
  const settled = { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false };
  assert.equal(applyLocalMuteChange(settled, false), settled);
});

test('mute pending: only a matching explicitMuted confirms; a stale new-Host frame is ignored in full (effective/global included)', () => {
  // User toggled explicit unmute while global layer is on and Host still had explicitMuted=true.
  const pendingUnmute = { muted: false, pending: false, hostEffectiveMuted: true, globalMuted: true };
  // Stale in-flight frame: explicit still true. Even though it is consistent with
  // the old state, it must not flip the UI back to muted nor alter the gate/hint.
  assert.equal(resolveConnectionMute(pendingUnmute, { explicitMuted: true, effectiveMuted: true, globalMuted: true }), pendingUnmute);
  assert.equal(resolveConnectionMute(pendingUnmute, { explicitMuted: true, effectiveMuted: false, globalMuted: false }), pendingUnmute);
  // Matching explicit false confirms: pending clears, UI stays unmuted, the Host's
  // effective mute (global layer still active) keeps the gate closed.
  assert.deepEqual(
    resolveConnectionMute(pendingUnmute, { explicitMuted: false, effectiveMuted: true, globalMuted: true }),
    { muted: false, pending: null, hostEffectiveMuted: true, globalMuted: true },
  );
  // Matching confirmation after the global layer was also lifted opens the gate.
  assert.deepEqual(
    resolveConnectionMute(pendingUnmute, { explicitMuted: false, effectiveMuted: false, globalMuted: false }),
    { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false },
  );
  // Pending muted:true ignores a stale false explicit frame, then confirms on true.
  const pendingMute = { muted: true, pending: true, hostEffectiveMuted: false, globalMuted: false };
  assert.equal(resolveConnectionMute(pendingMute, { explicitMuted: false, effectiveMuted: false, globalMuted: false }), pendingMute);
  assert.equal(resolveConnectionMute(pendingMute, { explicitMuted: false, effectiveMuted: true, globalMuted: true }), pendingMute);
  assert.deepEqual(
    resolveConnectionMute(pendingMute, { explicitMuted: true, effectiveMuted: true, globalMuted: false }),
    { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false },
  );
});

test('mute legacy Hosts: muted is used as both explicit and effective; old frames without any field keep local state', () => {
  const idle = { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false };
  // Old Host (no field): unchanged local state.
  assert.equal(resolveConnectionMute(idle, null), idle);
  assert.equal(resolveConnectionMute(idle, undefined), idle);
  // Older per-connection Host (only `muted`, via report or the plain boolean adapter):
  // it is this connection's explicit value and also the effective gate; no global hint.
  const legacyOn = resolveConnectionMute(idle, readConnectionMuteReport({ type: 'state', state: 'attached', muted: true }));
  assert.deepEqual(legacyOn, { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false });
  assert.equal(isUplinkMuted(legacyOn), true);
  const legacyOff = resolveConnectionMute(legacyOn, readConnectionMuteReport({ type: 'state', state: 'attached', muted: false }));
  assert.deepEqual(legacyOff, { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false });
  assert.equal(isUplinkMuted(legacyOff), false);
  // Boolean adapter behaves exactly like the old single-field contract.
  assert.deepEqual(resolveConnectionMute(idle, true), { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false });
  assert.deepEqual(resolveConnectionMute(legacyOn, false), { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false });
  assert.equal(resolveConnectionMute(idle, false), idle);
  // Pending muted:true ignores stale false, confirms on true; pending unmute ignores stale true.
  const muting = { muted: true, pending: true, hostEffectiveMuted: false, globalMuted: false };
  assert.equal(resolveConnectionMute(muting, false), muting);
  assert.deepEqual(resolveConnectionMute(muting, true), { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false });
  const unmuting = { muted: false, pending: false, hostEffectiveMuted: true, globalMuted: false };
  assert.equal(resolveConnectionMute(unmuting, true), unmuting);
  assert.deepEqual(resolveConnectionMute(unmuting, false), { muted: false, pending: null, hostEffectiveMuted: false, globalMuted: false });
  // A new-Host partial report with explicitMuted but no effective muted falls back to explicit for the gate.
  assert.deepEqual(
    resolveConnectionMute(idle, { explicitMuted: true, effectiveMuted: null, globalMuted: false }),
    { muted: true, pending: null, hostEffectiveMuted: true, globalMuted: false },
  );
});

/* -------------------------------------------------------------------------- */
/* Pure constraint mapping                                                     */
/* -------------------------------------------------------------------------- */

test('capture constraints: requested AEC/NS/AGC; applied / not-applied / unknown mapped explicitly', () => {
  assert.deepEqual(CAPTURE_EFFECT_CONSTRAINTS, ['echoCancellation', 'noiseSuppression', 'autoGainControl']);
  assert.deepEqual(CAPTURE_AUDIO_CONSTRAINTS, {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 16000,
    channelCount: 1,
  });

  const all = evaluateCaptureConstraints({
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 48000,
    channelCount: 1,
  });
  assert.equal(all.allApplied, true);
  assert.deepEqual(all.status, { echoCancellation: 'applied', noiseSuppression: 'applied', autoGainControl: 'applied' });
  assert.deepEqual(all.actual, {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 48000,
    channelCount: 1,
  });
  assert.equal(all.retried, false);
  assert.equal(all.retryError, null);
  assert.deepEqual(all.requested, CAPTURE_AUDIO_CONSTRAINTS);

  const partial = evaluateCaptureConstraints({ echoCancellation: false, noiseSuppression: true, sampleRate: '48000' });
  assert.equal(partial.allApplied, false);
  assert.deepEqual(partial.status, {
    echoCancellation: 'not-applied',
    noiseSuppression: 'applied',
    autoGainControl: 'unknown',
  });
  assert.equal(partial.actual.echoCancellation, false);
  assert.equal(partial.actual.noiseSuppression, true);
  assert.equal(partial.actual.autoGainControl, null);
  assert.equal(partial.actual.sampleRate, null, 'non-number settings are not trusted');
  assert.equal(partial.actual.channelCount, null);

  // Missing settings / old browsers: nothing is assumed applied.
  for (const raw of [undefined, null, {}, 'settings', 42, []]) {
    const unknown = evaluateCaptureConstraints(raw);
    assert.equal(unknown.allApplied, false);
    assert.deepEqual(unknown.status, {
      echoCancellation: 'unknown',
      noiseSuppression: 'unknown',
      autoGainControl: 'unknown',
    });
    assert.equal(unknown.actual.echoCancellation, null);
    assert.equal(unknown.actual.autoGainControl, null);
  }
  // Only strict booleans count as reported (strings are "unknown", not true).
  const strings = evaluateCaptureConstraints({ echoCancellation: 'true', noiseSuppression: 1, autoGainControl: 'false' });
  assert.deepEqual(strings.status, {
    echoCancellation: 'unknown',
    noiseSuppression: 'unknown',
    autoGainControl: 'unknown',
  });

  const retried = evaluateCaptureConstraints({ echoCancellation: false }, { attempted: true, error: 'OverconstrainedError: boom' });
  assert.equal(retried.retried, true);
  assert.equal(retried.retryError, 'OverconstrainedError: boom');
  assert.equal(retried.allApplied, false);
  assert.equal(evaluateCaptureConstraints({}, { attempted: true, error: '' }).retryError, null);
});

/* -------------------------------------------------------------------------- */
/* createDesktopAudio orchestration (fake WebAudio + WebSocket)                */
/* -------------------------------------------------------------------------- */

function createHarness(options = {}) {
  const sockets = [];
  const contexts = [];
  const workletNodes = [];
  let ticketSeq = 0;
  const harness = { sockets, contexts, workletNodes, ticketSeq: () => ticketSeq, getUserMediaCalls: 0, stoppedTracks: 0 };
  let settings = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    sampleRate: 48000,
    channelCount: 1,
    ...(options.settings ?? {}),
  };
  const applyCalls = [];
  harness.applyCalls = applyCalls;
  harness.getSettings = () => ({ ...settings });
  harness.getSettingsCalls = 0;

  const track = {
    readyState: 'live',
    stop() { this.readyState = 'ended'; harness.stoppedTracks += 1; },
  };
  if (options.hasGetSettings !== false) {
    track.getSettings = () => {
      harness.getSettingsCalls += 1;
      return { ...settings };
    };
  }
  if (options.hasApplyConstraints !== false) {
    track.applyConstraints = async (constraints) => {
      applyCalls.push(constraints);
      if (options.applyError) throw options.applyError;
      if (options.applyResult) settings = { ...settings, ...options.applyResult };
    };
  }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };

  class FakeAudioContext {
    constructor() {
      this.kind = contexts.length === 0 ? 'playback' : 'capture';
      contexts.push(this);
      this.destination = {};
      this.state = 'suspended';
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.outputLatency = 0;
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createBufferSource() {
      return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  class FakeWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
      workletNodes.push(this);
    }
    connect() {}
    disconnect() {}
  }
  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      this.onclose = null;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    accept() { this.readyState = 1; this.onopen?.(); }
    drop(code = 1006) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason: '' });
    }
    deliver(frame) {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) });
    }
    frames() { return this.sent; }
    muteFrames() { return this.sent.filter((frame) => frame.type === 'mute'); }
  }
  harness.FakeSocket = FakeSocket;

  const saved = {
    AudioContext: Object.getOwnPropertyDescriptor(globalThis, 'AudioContext'),
    AudioWorkletNode: Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeWorkletNode;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          harness.getUserMediaCalls += 1;
          return stream;
        },
      },
      language: 'en-US',
    },
    configurable: true,
    writable: true,
  });
  harness.restore = () => {
    for (const key of ['AudioContext', 'AudioWorkletNode', 'navigator']) {
      const descriptor = saved[key];
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };

  const api = {
    async audioTicket() {
      ticketSeq += 1;
      return {
        ok: true,
        value: { ticket: `ticket-${ticketSeq}`, expiresAt: Date.now() + 60_000, ttlMs: 60_000, port: 18080, running: true, path: '/audio', loopbackOnly: true },
      };
    },
  };
  harness.makeClient = () => createDesktopAudio({
    api,
    createSocket: (url, protocols) => new FakeSocket(url, protocols),
    reconnectBaseDelayMs: 1,
    reconnectMaxDelayMs: 2,
    maxReconnectAttempts: 5,
    random: () => 0.5,
  });
  harness.acceptNext = async (audio, expectedIndex) => {
    await waitUntil(() => sockets.length > expectedIndex, 2000, `socket ${expectedIndex + 1}`);
    sockets[expectedIndex].accept();
    await waitUntil(() => audio.getSnapshot().phase === 'active', 2000, `active after socket ${expectedIndex + 1}`);
    return sockets[expectedIndex];
  };
  return harness;
}

test('audio client: open sends no mute frame; explicit toggle sends one frame on this socket; state.muted confirms and stale frames are ignored', async () => {
  const harness = createHarness();
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    const first = await harness.acceptNext(audio, 0);
    await starting;
    assert.equal(audio.getSnapshot().phase, 'active');
    assert.equal(harness.getUserMediaCalls, 1);
    assert.deepEqual(first.muteFrames(), [], 'socket open must not send muted:false (or any mute frame)');
    assert.equal(audio.getSnapshot().muted, false);
    // The capture verification report is exposed in the snapshot as diagnostics.
    assert.equal(audio.getSnapshot().captureConstraints.allApplied, true);
    assert.equal(audio.getSnapshot().captureConstraints.actual.echoCancellation, true);

    // Explicit local mute: one connection-scoped mute frame, local gate closes.
    audio.setMuted(true);
    assert.deepEqual(first.muteFrames(), [{ type: 'mute', muted: true }]);
    assert.equal(audio.getSnapshot().muted, true);
    audio.setMuted(true);
    assert.equal(first.muteFrames().length, 1, 'same value is idempotent, no duplicate frame');

    // Host confirms this connection's muted state; no extra outgoing frame.
    first.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true, mutedConnections: { 7: true, 8: false } });
    assert.equal(audio.getSnapshot().muted, true);
    assert.equal(first.muteFrames().length, 1);

    // Explicit unmute: sent immediately; a stale state:true crossing it in
    // flight must not flip the local UI/gate back to muted.
    audio.setMuted(false);
    assert.deepEqual(first.muteFrames().at(-1), { type: 'mute', muted: false });
    assert.equal(audio.getSnapshot().muted, false);
    first.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true });
    assert.equal(audio.getSnapshot().muted, false, 'stale state:true ignored while unmute is pending');
    first.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: false });
    assert.equal(audio.getSnapshot().muted, false, 'matching state.muted confirms unmute');

    // Host-initiated mute of this connection is synced into UI/local gate.
    first.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true });
    assert.equal(audio.getSnapshot().muted, true);
    // Old Host: state frame without the field keeps the local state.
    first.deliver({ type: 'state', state: 'attached' });
    assert.equal(audio.getSnapshot().muted, true);
    // No pending toggle -> connection-scoped false is authoritative and clears it.
    first.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: false });
    assert.equal(audio.getSnapshot().muted, false);
  } finally {
    audio.dispose();
    harness.restore();
  }
});

test('audio client reconnect: never sends muted:false on open; re-asserts explicit muted:true and survives a stale false snapshot', async () => {
  const harness = createHarness();
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    let socket = await harness.acceptNext(audio, 0);
    await starting;
    assert.deepEqual(socket.muteFrames(), []);

    audio.setMuted(true);
    assert.deepEqual(socket.muteFrames(), [{ type: 'mute', muted: true }]);
    socket.deliver({ type: 'state', state: 'attached', muted: true });
    assert.equal(audio.getSnapshot().muted, true);

    // Drop and reconnect while locally muted. The new connection starts with
    // only an explicit muted:true; a snapshot saying false (new conn default)
    // is stale relative to that toggle and must not open the local gate.
    socket.drop(1006);
    socket = await harness.acceptNext(audio, 1);
    assert.deepEqual(socket.muteFrames(), [{ type: 'mute', muted: true }], 'new socket re-asserts explicit mute true only');
    socket.deliver({ type: 'state', state: 'attached', connectionId: 9, muted: false });
    assert.equal(audio.getSnapshot().muted, true, 'stale false snapshot cannot lift a pending local mute');
    socket.deliver({ type: 'state', state: 'attached', connectionId: 9, muted: true });
    assert.equal(audio.getSnapshot().muted, true);

    // Unmute explicitly (sent as a direct toggle), then drop while unmuted.
    audio.setMuted(false);
    assert.deepEqual(socket.muteFrames().at(-1), { type: 'mute', muted: false });
    socket.drop(1006);
    socket = await harness.acceptNext(audio, 2);
    assert.deepEqual(socket.muteFrames(), [], 'reconnect while unmuted sends nothing: no muted:false on open');
    assert.equal(audio.getSnapshot().muted, false);
  } finally {
    audio.dispose();
    harness.restore();
  }
});

test('audio client AEC retry: failing getSettings triggers applyConstraints; applied values are reported; no terminal error', async () => {
  const harness = createHarness({
    settings: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
    applyResult: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    await harness.acceptNext(audio, 0);
    await starting;
    assert.equal(audio.getSnapshot().phase, 'active');
    assert.equal(harness.applyCalls.length, 1, 'applyConstraints retried exactly once');
    assert.deepEqual(harness.applyCalls[0], {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 16000,
      channelCount: 1,
    });
    const report = audio.getSnapshot().captureConstraints;
    assert.equal(report.allApplied, true);
    assert.equal(report.retried, true);
    assert.equal(report.retryError, null);
    assert.equal(report.actual.echoCancellation, true);
    assert.equal(report.actual.sampleRate, 48000);
  } finally {
    audio.dispose();
    harness.restore();
  }
});

test('audio client AEC failure: rejected applyConstraints stays active but snapshot reports not-applied + retryError', async () => {
  const failure = Object.assign(new Error('Cannot satisfy constraint'), { name: 'OverconstrainedError' });
  const harness = createHarness({
    settings: { echoCancellation: false, noiseSuppression: true, autoGainControl: false },
    applyError: failure,
  });
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    await harness.acceptNext(audio, 0);
    await starting;
    assert.equal(harness.applyCalls.length, 1);
    const snapshot = audio.getSnapshot();
    assert.equal(snapshot.phase, 'active', 'AEC verification is advisory: capture keeps running');
    assert.equal(snapshot.error, null);
    assert.notEqual(snapshot.captureConstraints, null);
    assert.equal(snapshot.captureConstraints.allApplied, false);
    assert.equal(snapshot.captureConstraints.retried, true);
    assert.equal(snapshot.captureConstraints.retryError, 'Cannot satisfy constraint');
    assert.deepEqual(snapshot.captureConstraints.status, {
      echoCancellation: 'not-applied',
      noiseSuppression: 'applied',
      autoGainControl: 'not-applied',
    });
    assert.equal(snapshot.captureConstraints.actual.echoCancellation, false);
    assert.equal(snapshot.captureConstraints.actual.autoGainControl, false);
  } finally {
    audio.dispose();
    harness.restore();
  }
});

test('audio client old browser: missing getSettings/applyConstraints is reported as unknown, capture still starts', async () => {
  const harness = createHarness({ hasGetSettings: false, hasApplyConstraints: false });
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    await harness.acceptNext(audio, 0);
    await starting;
    const snapshot = audio.getSnapshot();
    assert.equal(snapshot.phase, 'active');
    assert.equal(snapshot.error, null);
    assert.equal(snapshot.captureConstraints.allApplied, false);
    assert.equal(snapshot.captureConstraints.retried, false);
    assert.equal(snapshot.captureConstraints.retryError, null);
    assert.deepEqual(snapshot.captureConstraints.status, {
      echoCancellation: 'unknown',
      noiseSuppression: 'unknown',
      autoGainControl: 'unknown',
    });
  } finally {
    audio.dispose();
    harness.restore();
  }
});

/* -------------------------------------------------------------------------- */
/* Two-layer mute orchestration (explicit switch vs Host effective gate)       */
/* -------------------------------------------------------------------------- */

function emitPcm(harness, sampleCount = 512) {
  const node = harness.workletNodes.at(-1);
  assert.ok(node !== undefined, 'capture worklet node exists');
  const samples = new Int16Array(sampleCount);
  samples.fill(120);
  node.port.onmessage({ data: { type: 'pcm', buffer: samples.buffer } });
}

test('audio client two-layer mute: Host global layer closes the worklet gate and sets the hint; explicit switch drives only UI; optimistic unmute cannot override the gate', async () => {
  const harness = createHarness();
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    const socket = await harness.acceptNext(audio, 0);
    await starting;
    const audioFrames = () => socket.sent.filter((frame) => frame.type === 'audio').length;
    const snapshotMute = () => {
      const snap = audio.getSnapshot();
      return [snap.muted, snap.hostEffectiveMuted, snap.globalMuted, snap.uplinkMuted];
    };

    // Unmuted and no Host mute layer: PCM flows.
    assert.deepEqual(snapshotMute(), [false, false, false, false]);
    emitPcm(harness);
    assert.equal(audioFrames(), 1);

    // New Host: global layer on, this connection explicitly unmuted, effective muted.
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: false, globalMuted: true });
    assert.deepEqual(snapshotMute(), [false, true, true, true], 'UI switch stays unmuted; effective gate + global hint close');
    emitPcm(harness);
    assert.equal(audioFrames(), 1, 'Host effective mute blocks local PCM uplink in the worklet path');
    assert.deepEqual(socket.muteFrames(), [], 'syncing a Host state frame never sends a mute frame back');

    // The local microphone button is the EXPLICIT switch: it can add local mute
    // (and later explicitly unmute) but never changes the global layer.
    audio.setMuted(true);
    assert.deepEqual(socket.muteFrames(), [{ type: 'mute', muted: true }]);
    assert.deepEqual(snapshotMute(), [true, true, true, true]);
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: true, globalMuted: true });

    // Explicit unmute: optimistic switch/UI change, mute frame sent, but the
    // Host-reported effective mute still closes the gate while global is on.
    audio.setMuted(false);
    assert.deepEqual(socket.muteFrames().at(-1), { type: 'mute', muted: false });
    assert.deepEqual(snapshotMute(), [false, true, true, true], 'optimistic unmute never clears hostEffectiveMuted/globalMuted');
    emitPcm(harness);
    assert.equal(audioFrames(), 1, 'optimistic unmute must not override the effective muted gate');

    // A stale frame (explicit still true) crossing the unmute frame in flight is ignored.
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: true, globalMuted: true });
    assert.deepEqual(snapshotMute(), [false, true, true, true], 'stale explicitMuted:true cannot flip the pending unmute UI');

    // Matching explicit=false confirms the toggle, but effective muted stays true
    // because the global layer is still active.
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true, explicitMuted: false, globalMuted: true });
    assert.deepEqual(snapshotMute(), [false, true, true, true]);
    emitPcm(harness);
    assert.equal(audioFrames(), 1, 'gate stays closed after confirmation while Host effective muted remains true');

    // Host lifts the global layer: effective muted false -> gate opens automatically.
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: false, explicitMuted: false, globalMuted: false });
    assert.deepEqual(snapshotMute(), [false, false, false, false], 'global unmute opens the gate without touching the explicit switch');
    emitPcm(harness);
    assert.equal(audioFrames(), 2, 'PCM resumes once the Host reports effective unmuted');

    // Older per-connection Host (only `muted`): same as before — it drives both
    // explicit and effective; no global hint (globalMuted stays false).
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: true });
    assert.deepEqual(snapshotMute(), [true, true, false, true]);
    emitPcm(harness);
    assert.equal(audioFrames(), 2);
    socket.deliver({ type: 'state', state: 'attached', connectionId: 7, muted: false });
    assert.deepEqual(snapshotMute(), [false, false, false, false]);
    emitPcm(harness);
    assert.equal(audioFrames(), 3);

    // Old Host with no field at all: local state is kept (no reset, no hint).
    audio.setMuted(true);
    socket.deliver({ type: 'state', state: 'attached' });
    assert.deepEqual(snapshotMute(), [true, false, false, true]);
  } finally {
    audio.dispose();
    harness.restore();
  }
});

test('uplink summary parser: only positive ids + mode enum are accepted; old/malformed state frames stay unreported', () => {
  assert.deepEqual(
    readConnectionUplinkReport({
      type: 'state', state: 'attached', connectionId: 7, muted: false,
      uplink: { selectedConnectionId: 3, mode: 'single' },
    }),
    { connectionId: 7, selectedConnectionId: 3, mode: 'single' },
  );
  assert.deepEqual(
    readConnectionUplinkReport({ type: 'state', connectionId: 7, uplink: { selectedConnectionId: null, mode: 'none' } }),
    { connectionId: 7, selectedConnectionId: null, mode: 'none' },
  );
  assert.deepEqual(
    readConnectionUplinkReport({ type: 'state', connectionId: 7, uplink: { selectedConnectionId: 7, mode: 'arbitrated' } }),
    { connectionId: 7, selectedConnectionId: 7, mode: 'arbitrated' },
  );
  // Extra fields in `uplink` are ignored; only id + mode are read.
  assert.deepEqual(
    readConnectionUplinkReport({ type: 'state', connectionId: 7, uplink: { selectedConnectionId: 3, mode: 'single', remote: '100.64.0.6' } }),
    { connectionId: 7, selectedConnectionId: 3, mode: 'single' },
  );
  // Old Host / absent summary / missing own connection id -> not reported.
  assert.equal(readConnectionUplinkReport({ type: 'state', state: 'attached', connectionId: 7, muted: true }), null);
  assert.equal(readConnectionUplinkReport({ type: 'state', state: 'attached', uplink: { selectedConnectionId: 3, mode: 'single' } }), null);
  assert.equal(readConnectionUplinkReport({ type: 'state', state: 'attached', connectionId: null, uplink: { selectedConnectionId: 3, mode: 'single' } }), null);
  // Wrong types / invalid ids / unknown modes are never coerced.
  for (const bad of [
    { connectionId: 7, uplink: { selectedConnectionId: 3, mode: 'winner' } },
    { connectionId: 7, uplink: { selectedConnectionId: 3 } },
    { connectionId: 7, uplink: { selectedConnectionId: '3', mode: 'single' } },
    { connectionId: 7, uplink: { selectedConnectionId: 0, mode: 'single' } },
    { connectionId: 7, uplink: { selectedConnectionId: -3, mode: 'single' } },
    { connectionId: 7, uplink: { selectedConnectionId: 3.5, mode: 'single' } },
    { connectionId: 7, uplink: { selectedConnectionId: 3, mode: 1 } },
    { connectionId: 7, uplink: null },
    { connectionId: 7, uplink: 'single' },
    { connectionId: '7', uplink: { selectedConnectionId: 3, mode: 'single' } },
    { connectionId: 0, uplink: { selectedConnectionId: 3, mode: 'single' } },
  ]) {
    assert.equal(readConnectionUplinkReport({ type: 'state', ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(readConnectionUplinkReport({ type: 'audio', connectionId: 7, uplink: { selectedConnectionId: 3, mode: 'single' } }), null);
  assert.equal(readConnectionUplinkReport(null), null);
  assert.equal(readConnectionUplinkReport('state'), null);
  assert.equal(readConnectionUplinkReport([]), null);

  // Role mapping: compare the selected source id with THIS connection id.
  assert.equal(uplinkSourceRole(null, null, null), 'unknown');
  assert.equal(uplinkSourceRole(7, 7, null), 'unknown');
  // No known own connection id (socket not connected / reconnecting) is
  // "unknown", never "none" (no device uplinking).
  assert.equal(uplinkSourceRole(null, 3, 'single'), 'unknown');
  assert.equal(uplinkSourceRole(7, 3, 'none'), 'none');
  assert.equal(uplinkSourceRole(7, null, 'none'), 'none');
  // L5: mode != 'none' with no selected id is the accepted-but-no-first-frame
  // moment: reported separately as 'pending', not "no device is uploading".
  assert.equal(uplinkSourceRole(7, null, 'single'), 'pending');
  assert.equal(uplinkSourceRole(7, null, 'arbitrated'), 'pending');
  assert.equal(uplinkSourceRole(7, 7, 'single'), 'local');
  assert.equal(uplinkSourceRole(7, 7, 'arbitrated'), 'local');
  assert.equal(uplinkSourceRole(7, 3, 'single'), 'other');
  assert.equal(uplinkSourceRole(7, 3, 'arbitrated'), 'other');
  // Desktop keepalive cadence is the same 10 s as Android (server token idle timeout is 45 s).
  assert.equal(PING_INTERVAL_MS, 10_000);
});

test('audio client uplink visibility: state.uplink drives connectionId/selectedConnectionId/mode and clears on socket loss', async () => {
  const harness = createHarness();
  const audio = harness.makeClient();
  try {
    const starting = audio.start({ port: 18080 });
    const socket = await harness.acceptNext(audio, 0);
    await starting;
    const role = () => {
      const snap = audio.getSnapshot();
      return uplinkSourceRole(snap.connectionId, snap.selectedConnectionId, snap.uplinkMode);
    };
    // No state frame yet: unknown, never invented.
    let snap = audio.getSnapshot();
    assert.equal(snap.connectionId, null);
    assert.equal(snap.selectedConnectionId, null);
    assert.equal(snap.uplinkMode, null);
    assert.equal(role(), 'unknown');

    // Gateway: this desktop audio socket is connection 11 and currently feeds MOSS.
    socket.deliver({
      type: 'state', state: 'attached', connectionId: 11, muted: false, explicitMuted: false, globalMuted: false,
      uplink: { selectedConnectionId: 11, mode: 'single' },
    });
    snap = audio.getSnapshot();
    assert.equal(snap.connectionId, 11);
    assert.equal(snap.selectedConnectionId, 11);
    assert.equal(snap.uplinkMode, 'single');
    assert.equal(role(), 'local');

    // Phone (connection 3) becomes the selected source while this desktop socket stays open.
    socket.deliver({
      type: 'state', state: 'attached', connectionId: 11, muted: false, explicitMuted: false, globalMuted: false,
      uplink: { selectedConnectionId: 3, mode: 'single' },
    });
    snap = audio.getSnapshot();
    assert.equal(snap.selectedConnectionId, 3);
    assert.equal(role(), 'other');

    // This computer is now muted while the other device still feeds MOSS:
    // `muted === true && role === 'other'` is exactly the overlay's loud hint condition.
    audio.setMuted(true);
    snap = audio.getSnapshot();
    assert.equal(snap.muted, true);
    assert.equal(role(), 'other');

    // Old/malformed state frames do not wipe the known summary.
    socket.deliver({ type: 'state', state: 'attached', connectionId: 11, muted: true });
    socket.deliver({ type: 'state', state: 'attached', connectionId: 11, uplink: { selectedConnectionId: '3', mode: 'single' } });
    assert.equal(audio.getSnapshot().selectedConnectionId, 3);
    assert.equal(audio.getSnapshot().uplinkMode, 'single');

    // Everyone muted: mode none clears the selected source -> role 'none'.
    socket.deliver({
      type: 'state', state: 'attached', connectionId: 11, muted: true, explicitMuted: true, globalMuted: false,
      uplink: { selectedConnectionId: null, mode: 'none' },
    });
    snap = audio.getSnapshot();
    assert.equal(snap.selectedConnectionId, null);
    assert.equal(snap.uplinkMode, 'none');
    assert.equal(role(), 'none');

    // Socket loss clears the connection-scoped summary (never show a dead connection's source).
    socket.drop();
    await waitUntil(() => audio.getSnapshot().connectionId === null, 2000, 'uplink summary cleared on socket drop');
    snap = audio.getSnapshot();
    assert.equal(snap.selectedConnectionId, null);
    assert.equal(snap.uplinkMode, null);
    assert.equal(role(), 'unknown');
  } finally {
    audio.dispose();
    harness.restore();
  }
});
