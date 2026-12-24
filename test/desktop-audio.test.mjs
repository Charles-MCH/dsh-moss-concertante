/**
 * Desktop audio + captions + Tailscale discovery + auto token + full approval
 * arguments (A4/A5/A6/A8).
 *
 * The pure helpers are imported straight from the TypeScript sources (Node
 * type stripping). The gateway tests start real `node:http` + `ws` servers on
 * an ephemeral loopback port and connect with a real `ws` client. Browser-only
 * APIs (getUserMedia / AudioWorklet loading / AudioContext scheduling) cannot
 * run under Node; their deterministic parts are covered here (including
 * executing the actual worklet processor source against a fake worklet
 * global), and the rest is listed in the manual acceptance checklist.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import './helpers/mock-dsh.mjs';

const { RemoteGateway } = await import('../src/gateway/server.ts');
const { AudioTicketStore, defaultAudioTicketStore, issueAudioTicket, AUDIO_TICKET_TTL_MS } = await import('../src/gateway/audio-tickets.ts');
const { ensureFirstRunToken, ensureActiveToken, hasActiveGatewayToken } = await import('../src/gateway/auto-token.ts');
const { detectTailscaleCandidates, isTailscaleIpv4, isTailscaleIpv6 } = await import('../src/gateway/tailscale.ts');
const {
  setGatewayRuntime,
  getGatewayRuntime,
  clearGatewayRuntime,
  setPendingAutoToken,
  peekPendingAutoToken,
  takePendingAutoToken,
  hasPendingAutoToken,
} = await import('../src/gateway/runtime.ts');
const {
  ControlPlane,
  RECENT_TRANSCRIPT_LIMIT,
  RECENT_TRANSCRIPT_MAX_TEXT_CHARS,
  fetchMossVoices,
  MAX_VOICES_RESPONSE_BYTES,
} = await import('../src/rpc.ts');
const {
  TARGET_INPUT_RATE,
  MAX_UPLINK_FRAME_BYTES,
  UPLINK_SAMPLES_PER_FRAME,
  WORKLET_PROCESSOR_NAME,
  WORKLET_PROCESSOR_SOURCE,
  UplinkFrameBuilder,
  encodeBase64,
  decodeBase64,
  floatToPcm16,
  clampFloatToPcm16,
  pcm16BytesToFloat32,
  pcm16ToLittleEndianBytes,
  resampleToPcm16,
  playedMsOfRun,
  playedMsOfRunAtOutput,
  selectInterruptRun,
  createDesktopAudio,
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  MAX_RECONNECT_ATTEMPTS,
} = await import('../client/audio.ts');
const { approvalFacts, normalizeState, normalizeTranscript, oneLine, clipText } = await import('../client/pure.ts');

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

const activeSockets = new Set();
const activeGateways = [];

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
  clearGatewayRuntime();
});

async function waitUntil(predicate, timeoutMs = 2500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await delay(10);
  }
}

/** Open a real ws client; resolves with a handle on open, or {rejected: status} on a rejected upgrade. */
function connectClient(url, protocols) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    activeSockets.add(ws);
    let settled = false;
    const frames = [];
    ws.on('message', (raw) => {
      const text = raw.toString();
      try {
        frames.push(JSON.parse(text));
      } catch {
        frames.push(text);
      }
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      reject(new Error('ws open timeout'));
    }, 3000);
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ws,
        frames,
        send(frame) {
          ws.send(JSON.stringify(frame));
        },
        async waitFor(predicate, ms = 2500) {
          const deadline = Date.now() + ms;
          for (;;) {
            const index = frames.findIndex(predicate);
            if (index >= 0) return frames.splice(index, 1)[0];
            if (Date.now() > deadline) {
              throw new Error(`timeout waiting for ws frame; buffered=[${frames.map((frame) => frame?.type).join(', ')}]`);
            }
            await delay(10);
          }
        },
      });
    });
    ws.once('unexpected-response', (_request, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const status = response.statusCode;
      response.resume();
      resolve({ rejected: status, ws });
    });
    ws.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

/* Fake GatewayHostPort for the gateway integration tests. */
function createFakeHost() {
  const state = {
    callState: 'attached',
    sentAudio: [],
    playbackEvents: [],
    interruptions: 0,
    audioListeners: new Set(),
    transcriptListeners: new Set(),
    stateListeners: new Set(),
    credentialRequests: new Map(),
    credentialListeners: new Set(),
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
    interrupt: () => {
      state.interruptions += 1;
    },
    mute: () => {},
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => ({}),
    onInteractionResolved: () => () => {},
    onInteractionNew: () => () => {},
    onPlaybackEvent: (event) => {
      state.playbackEvents.push(event);
    },
    pendingCredentialRequests: () => [...state.credentialRequests.values()].map((notice) => ({ ...notice, caller: { ...notice.caller } })),
    onCredentialRequest: (cb) => {
      state.credentialListeners.add(cb);
      return () => state.credentialListeners.delete(cb);
    },
  };
  const emitAudio = (chunk) => {
    const full = { sampleRate: 24000, chunkId: 'c0', runId: 'r0', turnId: 't0', last: false, ...chunk };
    for (const cb of [...state.audioListeners]) cb(full);
  };
  const emitCredentialRequest = (notice) => {
    const stored = { ...notice, caller: { ...(notice.caller ?? {}) } };
    state.credentialRequests.set(stored.requestId, stored);
    for (const cb of [...state.credentialListeners]) cb({ ...stored, caller: { ...stored.caller } });
  };
  const clearCredentialRequest = (ref) => {
    let removed = false;
    for (const [requestId, notice] of [...state.credentialRequests]) {
      if (notice.ref === ref) {
        state.credentialRequests.delete(requestId);
        removed = true;
      }
    }
    // The real manager calls notifyState() when a reminder is cleared.
    if (removed) for (const cb of [...state.stateListeners]) cb(state.callState);
  };
  return { host, state, emitAudio, emitCredentialRequest, clearCredentialRequest };
}

function createTokenCheck(token) {
  return {
    async verifyToken(presented) {
      return presented === token ? { id: 'tok-1', tokenHash: 'hash-1', label: 'test', createdAt: 1 } : undefined;
    },
  };
}

async function startGateway({ tickets, token = 'mlg_test_token_alpha_0123456789abcdefghijklmnop', gateway = {} } = {}) {
  const fake = createFakeHost();
  const instance = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokenCheck(token),
    audioTickets: tickets,
    ...gateway,
  });
  activeGateways.push(instance);
  await instance.start();
  return { instance, fake, port: instance.port, token };
}

/* -------------------------------------------------------------------------- */
/* A4 — audio ticket store                                                     */
/* -------------------------------------------------------------------------- */

test('audio ticket: 60s TTL, loopback-only redemption, single use', () => {
  assert.equal(AUDIO_TICKET_TTL_MS, 60_000);
  const store = new AudioTicketStore();
  let clock = 1_000_000;
  // A deterministic store for the boundary checks below.
  const timed = new AudioTicketStore({ now: () => clock, ttlMs: 60_000 });
  const first = timed.issue();
  assert.match(first.ticket, /^mlga_[A-Za-z0-9_-]{43}$/u);
  assert.equal(first.ttlMs, 60_000);
  assert.equal(first.expiresAt, clock + 60_000);
  assert.equal(AUDIO_TICKET_TTL_MS, 60_000);

  // Non-loopback peers are rejected and the ticket is NOT consumed.
  assert.deepEqual(timed.consume(first.ticket, { loopback: false }), { ok: false, reason: 'not-loopback' });
  assert.equal(timed.size, 1);

  // First loopback redemption succeeds; the second is invalid.
  assert.deepEqual(timed.consume(first.ticket, { loopback: true }), { ok: true, expiresAt: first.expiresAt });
  assert.equal(timed.size, 0);
  assert.deepEqual(timed.consume(first.ticket, { loopback: true }), { ok: false, reason: 'invalid' });

  // Independent tickets are distinct high-entropy values.
  const a = store.issue();
  const b = store.issue();
  assert.notEqual(a.ticket, b.ticket);
  assert.match(a.ticket, /^mlga_/u);
  assert.equal(store.consume('', { loopback: true }).reason, 'invalid');
  assert.equal(store.consume(null, { loopback: true }).reason, 'invalid');
  store.clear();
  assert.equal(store.size, 0);
});

test('audio ticket: expires after the TTL and old pending tickets are bounded', () => {
  let clock = 5000;
  const store = new AudioTicketStore({ now: () => clock, ttlMs: 60_000, maxPending: 2 });
  const early = store.issue();
  clock += 59_999;
  // Just before expiry: valid and consumed.
  const later = store.issue();
  assert.equal(store.consume(later.ticket, { loopback: true }).ok, true);
  // The older ticket is now exactly at its expiry boundary -> expired (and consumed).
  clock = early.expiresAt;
  assert.deepEqual(store.consume(early.ticket, { loopback: true }), { ok: false, reason: 'expired' });
  assert.deepEqual(store.consume(early.ticket, { loopback: true }), { ok: false, reason: 'invalid' });

  // maxPending evicts the oldest entry rather than growing without bound.
  clock = 200_000;
  const one = store.issue();
  const two = store.issue();
  const three = store.issue();
  assert.equal(store.size, 2);
  assert.equal(store.consume(one.ticket, { loopback: true }).reason, 'invalid');
  assert.equal(store.consume(two.ticket, { loopback: true }).ok, true);
  assert.equal(store.consume(three.ticket, { loopback: true }).ok, true);

  // issueAudioTicket uses the injected/default store.
  const viaDefault = issueAudioTicket(defaultAudioTicketStore);
  assert.match(viaDefault.ticket, /^mlga_/u);
  assert.equal(defaultAudioTicketStore.consume(viaDefault.ticket, { loopback: true }).ok, true);
  defaultAudioTicketStore.clear();
});

/* -------------------------------------------------------------------------- */
/* A4 — pure PCM16 / base64 / resampling / framing                             */
/* -------------------------------------------------------------------------- */

test('PCM16 little-endian, float conversion and base64 round-trip', () => {
  assert.equal(clampFloatToPcm16(0), 0);
  assert.equal(clampFloatToPcm16(1), 32767);
  assert.equal(clampFloatToPcm16(-1), -32768);
  assert.equal(clampFloatToPcm16(5), 32767);
  assert.equal(clampFloatToPcm16(-5), -32768);
  assert.equal(clampFloatToPcm16(Number.NaN), 0);
  assert.equal(clampFloatToPcm16(Number.POSITIVE_INFINITY), 0);
  assert.deepEqual(Array.from(floatToPcm16([0, 0.5, -0.5, 2])), [0, 16384, -16384, 32767]);
  assert.deepEqual(Array.from(pcm16ToLittleEndianBytes(new Int16Array([0x1234, -2, 0]))), [0x34, 0x12, 0xfe, 0xff, 0, 0]);
  assert.deepEqual(Array.from(pcm16BytesToFloat32(new Uint8Array([0x00, 0x40, 0x00, 0xc0]))), [0.5, -0.5]);
  assert.equal(pcm16BytesToFloat32(new Uint8Array([1])).length, 0);

  for (let length = 0; length <= 8; length += 1) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 53 + 7) & 0xff);
    const encoded = encodeBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'), `base64 length ${length}`);
    assert.deepEqual(Array.from(decodeBase64(encoded)), Array.from(bytes));
  }
  const samples = Int16Array.from([0, 1, -1, 32767, -32768, 1234, -1234, 250]);
  const roundTrip = pcm16BytesToFloat32(pcm16ToLittleEndianBytes(samples));
  for (let index = 0; index < samples.length; index += 1) {
    const expected = samples[index] / 32768;
    assert.ok(Math.abs(roundTrip[index] - expected) < 1e-4);
  }
});

test('linear resampler: 48k/24k -> 16k length, amplitude and equal-rate pass-through', () => {
  assert.equal(TARGET_INPUT_RATE, 16000);
  const silence = resampleToPcm16(new Float32Array(0), 48000);
  assert.equal(silence.length, 0);

  const constant = new Float32Array(1600).fill(0.5);
  const from48 = resampleToPcm16(constant, 48000);
  assert.equal(from48.length, Math.floor((1600 - 1) / 3) + 1);
  for (const value of from48) assert.ok(Math.abs(value - 16384) <= 1);

  const from24 = resampleToPcm16(new Float32Array(240).fill(-0.25), 24000);
  assert.equal(from24.length, Math.floor((240 - 1) / 1.5) + 1);
  for (const value of from24) assert.ok(Math.abs(value - -8192) <= 1);

  // Same rate is a pure float -> PCM16 conversion.
  assert.deepEqual(Array.from(resampleToPcm16(new Float32Array([0, 0.5, -0.5]), 16000)), [0, 16384, -16384]);
  // 1 second of 48k audio becomes ~16000 samples at 16k.
  const oneSecond = resampleToPcm16(new Float32Array(48000).fill(0.1), 48000, 16000);
  assert.ok(Math.abs(oneSecond.length - 16000) <= 2);
  // Invalid rates produce nothing rather than throwing.
  assert.equal(resampleToPcm16(new Float32Array(10), 0).length, 0);
  assert.equal(resampleToPcm16(new Float32Array(10), -48000).length, 0);
});

test('AudioWorklet source executes and streams 48k -> 16k as 1024-byte PCM16 frames', () => {
  assert.equal(WORKLET_PROCESSOR_NAME, 'moss-pcm16-uplink');
  assert.ok(WORKLET_PROCESSOR_SOURCE.includes("registerProcessor('moss-pcm16-uplink'"));
  assert.ok(WORKLET_PROCESSOR_SOURCE.includes('const TARGET_RATE = 16000;'));
  assert.ok(WORKLET_PROCESSOR_SOURCE.includes('const FRAME_SAMPLES = 512;'));

  let Registered = null;
  class FakeProcessor {
    constructor() {
      this.posted = [];
      const self = this;
      this.port = {
        onmessage: null,
        postMessage(message, transfer) {
          self.posted.push({ message, transfer });
        },
      };
    }
  }
  const register = (name, cls) => {
    assert.equal(name, 'moss-pcm16-uplink');
    Registered = cls;
  };
  // Execute the exact source the browser would load; `sampleRate` is a global
  // in AudioWorkletGlobalScope, supplied here as a function parameter.
  const factory = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', `${WORKLET_PROCESSOR_SOURCE}\nreturn sampleRate;`);
  assert.equal(factory(FakeProcessor, register, 48000), 48000);
  assert.equal(typeof Registered, 'function');
  const processor = new Registered();
  assert.equal(processor.process([[]]), true);

  const block = new Float32Array(128).fill(0.25);
  for (let index = 0; index < 375; index += 1) assert.equal(processor.process([[block]]), true); // 48000 input samples = 1 s
  // 16000 output samples = 31 full frames (15872 samples) + 128 pending.
  assert.equal(processor.posted.length, 31);
  assert.equal(processor.pendingLength, 128);
  assert.equal(processor.pending.length, 512);
  for (const { message, transfer } of processor.posted) {
    assert.equal(message.type, 'pcm');
    assert.ok(message.buffer instanceof ArrayBuffer);
    assert.equal(message.buffer.byteLength, 1024);
    assert.equal(transfer.length, 1);
    assert.equal(transfer[0], message.buffer);
    const samples = new Int16Array(message.buffer);
    assert.equal(samples.length, 512);
    for (const value of samples) assert.ok(Math.abs(value - 8192) <= 1, `sample ${value}`);
  }

  // The stop message makes process() return false so the node can be collected.
  processor.port.onmessage({ data: { type: 'stop' } });
  assert.equal(processor.process([[block]]), false);
});

test('UplinkFrameBuilder chunks to <=1024 bytes with strictly increasing seq + canonical base64', () => {
  assert.equal(MAX_UPLINK_FRAME_BYTES, 1024);
  assert.equal(UPLINK_SAMPLES_PER_FRAME, 512);
  const builder = new UplinkFrameBuilder();
  assert.equal(builder.nextSeq, 0);
  assert.deepEqual(builder.push(new Int16Array(0)), []);
  assert.deepEqual(builder.push(new Int16Array(300).fill(7)), []);
  assert.equal(builder.pendingSamples, 300);
  const frames = builder.push(new Int16Array(724).fill(7));
  assert.equal(frames.length, 2);
  assert.equal(builder.pendingSamples, 0);
  assert.equal(builder.nextSeq, 2);
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.type, 'audio');
    assert.equal(frame.seq, index);
    const bytes = Buffer.from(frame.data, 'base64');
    assert.equal(bytes.length, 1024);
    assert.equal(bytes.toString('base64'), frame.data, 'canonical base64');
    assert.deepEqual(Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)), new Array(512).fill(7));
  }
  // Partial frames are buffered, never emitted oversize.
  assert.deepEqual(builder.push(new Int16Array(100).fill(9)), []);
  assert.equal(builder.pendingSamples, 100);
  builder.dropPending();
  assert.equal(builder.pendingSamples, 0);
  assert.equal(builder.nextSeq, 2);
  const afterDropA = builder.push(new Int16Array(512));
  const afterDropB = builder.push(new Int16Array(512));
  assert.deepEqual([...afterDropA, ...afterDropB].map((frame) => frame.seq), [2, 3]);
  builder.reset();
  assert.equal(builder.nextSeq, 0);
  assert.equal(builder.pendingSamples, 0);
});

test('playedMsOfRun counts only actually played milliseconds', () => {
  const spans = [
    { startTime: 0, endTime: 0.4, played: true }, // fully played: 400ms
    { startTime: 0.4, endTime: 1.4, played: false }, // currently sounding: 500ms heard at 0.9
    { startTime: 1.4, endTime: 2.4, played: false }, // queued: 0ms
    { startTime: 0.4, endTime: 1.4, played: false, cancelled: true }, // cancelled: ignored
  ];
  assert.equal(playedMsOfRun(spans, 0.9), 900);
  assert.equal(playedMsOfRun(spans, 0.2), 400, 'only the fully-played chunk counts before the next chunk starts');
  assert.equal(playedMsOfRun([], 12), 0);
  assert.equal(playedMsOfRun([{ startTime: 2, endTime: 3, played: false }], 1), 0);
  assert.equal(playedMsOfRun([{ startTime: 2, endTime: 3, played: false }], 10), 1000);
});

/* -------------------------------------------------------------------------- */
/* A6 — Tailscale candidate detection                                          */
/* -------------------------------------------------------------------------- */

test('Tailscale range predicates accept only 100.64.0.0/10 and fd7a:115c:a1e0::/48', () => {
  assert.equal(isTailscaleIpv4('100.64.0.1'), true);
  assert.equal(isTailscaleIpv4('100.100.100.100'), true);
  assert.equal(isTailscaleIpv4('100.127.255.254'), true);
  assert.equal(isTailscaleIpv4('100.63.255.255'), false);
  assert.equal(isTailscaleIpv4('100.128.0.1'), false);
  assert.equal(isTailscaleIpv4('192.168.1.2'), false);
  assert.equal(isTailscaleIpv4('10.0.0.1'), false);
  assert.equal(isTailscaleIpv4('not-an-ip'), false);

  assert.equal(isTailscaleIpv6('fd7a:115c:a1e0::1'), true);
  assert.equal(isTailscaleIpv6('FD7A:115C:A1E0:0000::abcd'), true);
  assert.equal(isTailscaleIpv6('fd7a:115c:a1e0::1%tailscale0'), true);
  assert.equal(isTailscaleIpv6('fd7a:115c:a1e1::1'), false);
  assert.equal(isTailscaleIpv6('fd00::1'), false);
  assert.equal(isTailscaleIpv6('fe80::1'), false);
  assert.equal(isTailscaleIpv6('::1'), false);
  assert.equal(isTailscaleIpv6('100.64.0.1'), false);
});

test('detectTailscaleCandidates filters os.networkInterfaces data to Tailscale ranges', () => {
  const fakeInterfaces = {
    lo: [
      { address: '127.0.0.1', family: 'IPv4', internal: true, mac: '00:00:00:00:00:00' },
      { address: '::1', family: 'IPv6', internal: true, mac: '00:00:00:00:00:00' },
    ],
    eth0: [
      { address: '192.168.1.10', family: 'IPv4', internal: false, mac: 'aa' },
      { address: 'fe80::1234', family: 'IPv6', internal: false, mac: 'aa' },
    ],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false, mac: 'bb' }],
    utun3: [{ address: '100.101.102.103', family: 'IPv4', internal: false, mac: 'cc' }],
    tailscale0: [
      { address: '100.64.0.1', family: 'IPv4', internal: false, mac: 'dd' },
      { address: 'fd7a:115c:a1e0::1234', family: 'IPv6', internal: false, mac: 'dd' },
      { address: 'fe80::abcd', family: 'IPv6', internal: false, mac: 'dd' },
    ],
    // Duplicate + an internal entry that happens to be in the CGNAT range.
    tailscale1: [
      { address: '100.101.102.103', family: 'IPv4', internal: false, mac: 'ee' },
      { address: '100.64.9.9', family: 'IPv4', internal: true, mac: 'ee' },
    ],
    weird: [null, { address: '', family: 'IPv4', internal: false }, { address: '100.120.0.1', family: 4, internal: false }],
  };
  const candidates = detectTailscaleCandidates(fakeInterfaces);
  assert.deepEqual(
    candidates.map((candidate) => [candidate.address, candidate.family, candidate.interface]),
    [
      ['100.64.0.1', 'IPv4', 'tailscale0'],
      ['100.101.102.103', 'IPv4', 'utun3'],
      ['100.120.0.1', 'IPv4', 'weird'],
      ['fd7a:115c:a1e0::1234', 'IPv6', 'tailscale0'],
    ],
  );
  // Real machine: never throws and every returned address is in the Tailscale ranges.
  const real = detectTailscaleCandidates();
  assert.ok(Array.isArray(real));
  for (const candidate of real) {
    assert.ok(candidate.family === 'IPv4' ? isTailscaleIpv4(candidate.address) : isTailscaleIpv6(candidate.address));
  }
  assert.deepEqual(detectTailscaleCandidates(null), []);
});

/* -------------------------------------------------------------------------- */
/* A6 — automatic first-run / first-enable token                               */
/* -------------------------------------------------------------------------- */

function createTokenStore(initial = []) {
  const records = initial.map((record) => ({ ...record }));
  let seq = 0;
  return {
    records,
    created: [],
    async listTokens() {
      return records.map((record) => ({ ...record }));
    },
    async createToken(label) {
      seq += 1;
      const record = { id: `auto-${seq}`, tokenHash: `hash-${seq}`, label, createdAt: 1000 + seq };
      const created = { token: `mlg_auto_token_${seq}`, record };
      records.push(record);
      this.created.push(created);
      return created;
    },
  };
}

test('ensureFirstRunToken only mints when no token record has ever existed; ensureActiveToken only when none is active', async () => {
  assert.equal(hasActiveGatewayToken([]), false);
  assert.equal(hasActiveGatewayToken([{ id: 'r1', revokedAt: 5 }]), false);
  assert.equal(hasActiveGatewayToken([{ id: 'r1' }, { id: 'r2' }]), true);

  // First ever start: no tokens at all -> one label-`auto` token.
  const fresh = createTokenStore();
  const first = await ensureFirstRunToken(fresh);
  assert.equal(first.token, 'mlg_auto_token_1');
  assert.equal(first.record.label, 'auto');
  assert.equal(fresh.created.length, 1);
  // Second start with the token present -> nothing new.
  assert.equal(await ensureFirstRunToken(fresh), null);
  assert.equal(fresh.created.length, 1);

  // All tokens revoked before a restart -> still not "first run", no new token.
  const revoked = createTokenStore([{ id: 'old', label: 'auto', tokenHash: 'h', createdAt: 1, revokedAt: 2 }]);
  assert.equal(await ensureFirstRunToken(revoked), null);
  assert.equal(revoked.created.length, 0);
  // ...but enabling remote access again with no ACTIVE token does mint one.
  const reenabled = await ensureActiveToken(revoked);
  assert.equal(reenabled.record.label, 'auto');
  assert.equal(revoked.created.length, 1);
  // With an active token, enabling again does nothing.
  assert.equal(await ensureActiveToken(revoked), null);
  assert.equal(revoked.created.length, 1);
  // Empty store via ensureActiveToken also mints.
  const empty = createTokenStore();
  assert.equal((await ensureActiveToken(empty)).record.label, 'auto');
});

/* -------------------------------------------------------------------------- */
/* A5/A4/A6 — RPC control plane (fake manager)                                 */
/* -------------------------------------------------------------------------- */

const OWNER = { principal: { kind: 'owner' } };
const PHONE = { principal: { kind: 'phone' } };

function createFakeManager(options = {}) {
  const gateway = { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [], ...(options.gateway ?? {}) };
  const tokens = (options.tokens ?? []).map((record) => ({ ...record }));
  const transcriptListeners = new Set();
  let tokenSeq = 0;
  const state = {
    gateway,
    tokens,
    credentialRequests: (options.credentialRequests ?? []).map((notice) => ({ ...notice, caller: { ...(notice.caller ?? {}) } })),
  };
  const manager = {
    state,
    transcriptListeners,
    dismissCalls: [],
    async ensureReady() {},
    onTranscript(cb) {
      transcriptListeners.add(cb);
      return () => transcriptListeners.delete(cb);
    },
    async getState() {
      return {
        state: 'idle',
        callState: 'idle',
        call: { callId: null, state: 'idle', sessionId: null, targetSessionId: null, muted: false, startedAt: null, lastError: null, targetSessionIds: [] },
        targetSessionId: null,
        target: null,
        muted: false,
        settings: { gateway: { ...state.gateway }, summarizerCloudConsent: false, currentTarget: null },
        summarizerCloudConsent: false,
        pendingInteractions: [],
        pendingCredentialRequests: state.credentialRequests.map((notice) => ({ ...notice, caller: { ...notice.caller } })),
        tasks: [],
        lastError: null,
        toolRegistryAvailable: true,
        toolRegistryError: null,
        version: '0.0.1',
      };
    },
    async getSettingsView() {
      return {
        settings: { gateway: { ...state.gateway } },
        summarizerCloudConsent: false,
        currentTarget: null,
        callActive: false,
        defaults: {},
        profileLimits: {},
      };
    },
    async updateSettings(raw) {
      if (raw !== null && typeof raw === 'object' && raw.gateway !== null && typeof raw.gateway === 'object') {
        state.gateway = { ...state.gateway, ...raw.gateway };
      }
      return {
        settings: { gateway: { ...state.gateway } },
        summarizerCloudConsent: false,
        currentTarget: null,
        notice: '',
        warnings: [],
        requiresRestart: false,
      };
    },
    async listTokens() {
      return { tokens: state.tokens.map((record) => ({ ...record })) };
    },
    async createToken(label) {
      tokenSeq += 1;
      const record = { id: `auto-${tokenSeq}`, tokenHash: `hash-${tokenSeq}`, label: typeof label === 'string' ? label : 'default', createdAt: 5000 + tokenSeq };
      const created = { token: `mlg_auto_rpc_${tokenSeq}`, record };
      state.tokens.push(record);
      return created;
    },
    emitTranscript(line) {
      for (const listener of [...transcriptListeners]) listener(line);
    },
    dismissCredentialRequest(ref) {
      manager.dismissCalls.push(ref);
      const before = state.credentialRequests.length;
      state.credentialRequests = state.credentialRequests.filter((notice) => notice.ref !== ref);
      return state.credentialRequests.length < before;
    },
  };
  return manager;
}

test('RPC state attaches the recentTranscript ring buffer (last 50, oldest first)', async () => {
  assert.equal(RECENT_TRANSCRIPT_LIMIT, 50);
  const manager = createFakeManager();
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });
  assert.equal(manager.transcriptListeners.size, 1, 'ControlPlane subscribes to manager.onTranscript');

  let state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.deepEqual(state.value.recentTranscript, []);

  for (let index = 0; index < 55; index += 1) {
    manager.emitTranscript({ role: index % 2 === 0 ? 'user' : 'assistant', text: `line-${index}`, at: 1000 + index });
  }
  state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.equal(state.value.recentTranscript.length, 50);
  assert.deepEqual(state.value.recentTranscript[0], { role: 'assistant', text: 'line-5', at: 1005 });
  assert.deepEqual(state.value.recentTranscript[49], { role: 'user', text: 'line-54', at: 1054 });
  // Returned snapshot is a copy: mutating it does not corrupt the buffer.
  state.value.recentTranscript.pop();
  const again = await control.handle('state', {}, undefined, OWNER);
  assert.equal(again.value.recentTranscript.length, 50);
  // The manager's own state fields are preserved (no replacement).
  assert.equal(again.value.state, 'idle');
  assert.equal(again.value.version, '0.0.1');

  // Malformed lines and empty text are ignored; missing `at` gets a finite fallback.
  manager.emitTranscript(null);
  manager.emitTranscript({ role: 'user', text: '' });
  manager.emitTranscript({ role: 7, text: 'nope' });
  manager.emitTranscript({ role: 'user', text: 'fallback-at' });
  const last = await control.handle('state', {}, undefined, OWNER);
  assert.equal(last.value.recentTranscript.length, 50);
  assert.equal(last.value.recentTranscript[49].text, 'fallback-at');
  assert.equal(typeof last.value.recentTranscript[49].at, 'number');
  assert.equal(Number.isFinite(last.value.recentTranscript[49].at), true);
  control.dispose();
  assert.equal(manager.transcriptListeners.size, 0);
});

test('P1-fix RPC recentTranscript: versions sharing role+at+runId overwrite one caption row in place; unrelated runs/roles and anonymous lines still append', async () => {
  const manager = createFakeManager();
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });
  // Defensive behavior if multiple versions of one reply ever reach the RPC
  // buffer (e.g. a replayed draft): they share runId + one stable `at`, so the
  // newest text must replace the old row instead of stacking captions.
  manager.emitTranscript({ role: 'assistant', text: '在', at: 500, runId: 'run-same', final: false });
  manager.emitTranscript({ role: 'assistant', text: '在呢，', at: 500, runId: 'run-same', final: false });
  manager.emitTranscript({ role: 'assistant', text: '在呢，听得见，你说。', at: 500, runId: 'run-same', final: false });
  let state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.deepEqual(
    state.value.recentTranscript,
    [{ role: 'assistant', text: '在呢，听得见，你说。', at: 500 }],
    'three versions of the same run collapse into ONE caption row carrying the latest text',
  );
  // The finalized version of the same run/at overwrites the draft row: still one row.
  manager.emitTranscript({ role: 'assistant', text: '在呢，听得见，你说。', at: 500, runId: 'run-same', final: true });
  // A different run at the same tick and a user line at the same tick stay distinct rows.
  manager.emitTranscript({ role: 'assistant', text: '另一轮回复', at: 500, runId: 'run-other', final: true });
  manager.emitTranscript({ role: 'user', text: '在呢，听得见，你说。', at: 500, runId: 'run-same', final: true });
  // Lines without runId keep their append-only behavior (no accidental merge).
  manager.emitTranscript({ role: 'assistant', text: '匿名一', at: 900 });
  manager.emitTranscript({ role: 'assistant', text: '匿名二', at: 900 });
  state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.deepEqual(state.value.recentTranscript, [
    { role: 'assistant', text: '在呢，听得见，你说。', at: 500 },
    { role: 'assistant', text: '另一轮回复', at: 500 },
    { role: 'user', text: '在呢，听得见，你说。', at: 500 },
    { role: 'assistant', text: '匿名一', at: 900 },
    { role: 'assistant', text: '匿名二', at: 900 },
  ]);
  // Internal runId metadata never leaks onto the snapshot/wire entry shape.
  assert.deepEqual(Object.keys(state.value.recentTranscript[0]).sort(), ['at', 'role', 'text']);
  control.dispose();

  // Ring-buffer eviction keeps the parallel runId metadata aligned with the rows.
  const limitedManager = createFakeManager();
  const limited = new ControlPlane(limitedManager, { audioTickets: new AudioTicketStore(), transcriptLimit: 2 });
  limitedManager.emitTranscript({ role: 'assistant', text: 'r1-a', at: 100, runId: 'r1' });
  limitedManager.emitTranscript({ role: 'assistant', text: 'r2-a', at: 200, runId: 'r2' });
  limitedManager.emitTranscript({ role: 'assistant', text: 'r3-a', at: 300, runId: 'r3' }); // evicts r1
  limitedManager.emitTranscript({ role: 'assistant', text: 'r3-b', at: 300, runId: 'r3' }); // upserts r3
  limitedManager.emitTranscript({ role: 'assistant', text: 'r1-b', at: 100, runId: 'r1' }); // r1 is gone → appends, evicts r2
  const limitedState = await limited.handle('state', {}, undefined, OWNER);
  assert.equal(limitedState.ok, true);
  assert.deepEqual(limitedState.value.recentTranscript, [
    { role: 'assistant', text: 'r3-b', at: 300 },
    { role: 'assistant', text: 'r1-b', at: 100 },
  ]);
  limited.dispose();
});

test('RPC audio.ticket: owner-only, short-lived, single-use, port from runtime', async () => {
  const store = new AudioTicketStore();
  const control = new ControlPlane(createFakeManager(), { audioTickets: store });
  setGatewayRuntime({
    running: true,
    port: 19001,
    addresses: [{ address: '127.0.0.1', port: 19001, family: 'IPv4' }],
    tailscaleEnabled: false,
    tailscaleAddress: null,
  });

  const forbidden = await control.handle('audio.ticket', {}, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'moss-concertante/forbidden');
  assert.equal((await control.handle('audio.ticket', {}, undefined, undefined)).ok, false);
  assert.equal(store.size, 0, 'a forbidden call must not mint a ticket');

  const result = await control.handle('audio.ticket', {}, undefined, OWNER);
  assert.equal(result.ok, true);
  assert.match(result.value.ticket, /^mlga_/u);
  assert.equal(result.value.ttlMs, AUDIO_TICKET_TTL_MS);
  assert.equal(result.value.expiresAt - Date.now() > 50_000, true);
  assert.equal(result.value.port, 19001);
  assert.equal(result.value.running, true);
  assert.equal(result.value.path, '/audio');
  assert.equal(result.value.loopbackOnly, true);

  // The ticket the RPC returned is redeemable exactly once on loopback.
  assert.equal(store.consume(result.value.ticket, { loopback: true }).ok, true);
  assert.equal(store.consume(result.value.ticket, { loopback: true }).ok, false);
  // The same ticket cannot be redeemed from a non-loopback peer even first.
  const second = await control.handle('audio.ticket', {}, undefined, OWNER);
  assert.equal(second.ok, true);
  assert.notEqual(second.value.ticket, result.value.ticket);
  assert.deepEqual(store.consume(second.value.ticket, { loopback: false }), { ok: false, reason: 'not-loopback' });
  assert.equal(store.consume(second.value.ticket, { loopback: true }).ok, true);
  control.dispose();
});

test('RPC settings.set auto-creates a token only on tailscaleEnabled false->true with no active token', async () => {
  const control = new ControlPlane(createFakeManager(), { audioTickets: new AudioTicketStore() });
  const enable = { settings: { gateway: { port: 17862, tailscaleEnabled: true, tailscaleAddress: '100.101.102.103', sourceAllowlist: [] } } };

  const first = await control.handle('settings.set', enable, undefined, OWNER);
  assert.equal(first.ok, true);
  assert.equal(first.value.settings.gateway.tailscaleEnabled, true);
  assert.ok(first.value.autoToken);
  assert.equal(first.value.autoToken.record.label, 'auto');
  assert.match(first.value.autoToken.token, /^mlg_auto_rpc_/u);
  assert.equal(first.value.autoToken.record.revokedAt, undefined);

  // Saving again while still enabled does not create another token.
  const again = await control.handle('settings.set', enable, undefined, OWNER);
  assert.equal(again.ok, true);
  assert.equal(again.value.autoToken, undefined);

  // Disable, then re-enable while an active token exists: still no new token.
  await control.handle('settings.set', { settings: { gateway: { tailscaleEnabled: false } } }, undefined, OWNER);
  const reenabled = await control.handle('settings.set', enable, undefined, OWNER);
  assert.equal(reenabled.ok, true);
  assert.equal(reenabled.value.autoToken, undefined);

  // Revoke every token, disable, then enable again -> exactly one fresh auto token.
  const manager = control.manager;
  for (const record of manager.state.tokens) record.revokedAt = 1;
  await control.handle('settings.set', { settings: { gateway: { tailscaleEnabled: false } } }, undefined, OWNER);
  const afterRevoke = await control.handle('settings.set', enable, undefined, OWNER);
  assert.equal(afterRevoke.ok, true);
  assert.ok(afterRevoke.value.autoToken);
  assert.equal(afterRevoke.value.autoToken.record.label, 'auto');
  const active = manager.state.tokens.filter((record) => record.revokedAt === undefined);
  assert.equal(active.length, 1);
  assert.equal(manager.state.tokens.length, 2);
  control.dispose();
});

test('RPC gateway.candidates returns runtime facts and hands out a pending auto token exactly once', async () => {
  const manager = createFakeManager({ gateway: { port: 17862, tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' } });
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });
  setGatewayRuntime({
    running: true,
    port: 19111,
    addresses: [
      { address: '127.0.0.1', port: 19111, family: 'IPv4' },
      { address: '100.101.102.103', port: 19111, family: 'IPv4' },
    ],
    tailscaleEnabled: true,
    tailscaleAddress: '100.101.102.103',
  });
  setPendingAutoToken({ token: 'mlg_first_run_plaintext', record: { id: 'auto-1', tokenHash: 'hash', label: 'auto', createdAt: 1 } });
  assert.equal(hasPendingAutoToken(), true);

  const forbidden = await control.handle('gateway.candidates', {}, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(hasPendingAutoToken(), true, 'non-owner requests must not consume the plaintext token');

  const first = await control.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(first.ok, true);
  assert.ok(Array.isArray(first.value.candidates));
  assert.equal(first.value.port, 19111);
  assert.equal(first.value.running, true);
  assert.equal(first.value.tailscaleEnabled, true);
  assert.equal(first.value.tailscaleAddress, '100.101.102.103');
  assert.deepEqual(first.value.addresses, [
    { address: '127.0.0.1', port: 19111, family: 'IPv4' },
    { address: '100.101.102.103', port: 19111, family: 'IPv4' },
  ]);
  assert.equal(first.value.autoToken.token, 'mlg_first_run_plaintext');
  assert.equal(first.value.autoToken.record.label, 'auto');

  const second = await control.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(second.ok, true);
  assert.equal(second.value.autoToken, null);
  assert.equal(hasPendingAutoToken(), false);

  // Runtime not started yet: falls back to the saved settings for port/flags.
  clearGatewayRuntime();
  const stopped = await control.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.running, false);
  assert.equal(stopped.value.port, 17862);
  assert.equal(stopped.value.tailscaleEnabled, true);
  assert.equal(stopped.value.tailscaleAddress, '100.101.102.103');
  assert.deepEqual(stopped.value.addresses, []);
  assert.equal(stopped.value.autoToken, null);
  control.dispose();

  // Runtime registry snapshots are copies and takePendingAutoToken is one-shot.
  setGatewayRuntime({ running: true, port: 1, addresses: [{ address: '127.0.0.1', port: 1, family: 'IPv4' }], tailscaleEnabled: false, tailscaleAddress: null });
  const runtime = getGatewayRuntime();
  runtime.addresses[0].port = 999;
  assert.equal(getGatewayRuntime().addresses[0].port, 1);
  setPendingAutoToken({ token: 't', record: { id: 'a', tokenHash: 'h', label: 'auto', createdAt: 1 } });
  assert.equal(takePendingAutoToken().token, 't');
  assert.equal(takePendingAutoToken(), null);
});

/* -------------------------------------------------------------------------- */
/* A4 — gateway: loopback ticket WebSocket path + audio receipts               */
/* -------------------------------------------------------------------------- */

test('gateway /audio: loopback ticket via subprotocol and query param, one-time use, audio frames + receipts', async () => {
  const tickets = new AudioTicketStore();
  const { instance, fake, port } = await startGateway({ tickets });
  const base = `ws://127.0.0.1:${port}/audio`;

  const ticket = tickets.issue();
  const client = await connectClient(base, ['moss-concertante.v1', `ticket.${ticket.ticket}`]);
  assert.ok(client.ws, 'loopback ticket connection opens');
  await waitUntil(() => instance.getStats().ticketConnections === 1, 2000, 'ticket connection counted');
  assert.equal(instance.getStats().tokenConnections, 0, 'ticket connections are not counted as token/remote clients');
  assert.equal(tickets.consume(ticket.ticket, { loopback: true }).reason, 'invalid', 'handshake consumed the ticket');

  // Replaying the same one-time ticket is rejected with 401.
  const replay = await connectClient(base, ['moss-concertante.v1', `ticket.${ticket.ticket}`]);
  assert.equal(replay.rejected, 401);
  assert.ok(!replay.ws || replay.ws.readyState !== WebSocket.OPEN);

  // The query-parameter fallback also works on loopback.
  const viaQueryTicket = tickets.issue();
  const queryClient = await connectClient(`${base}?ticket=${encodeURIComponent(viaQueryTicket.ticket)}`, ['moss-concertante.v1']);
  assert.ok(queryClient.ws, 'loopback ?ticket= connection opens');
  await waitUntil(() => instance.getStats().ticketConnections === 2, 2000, 'second ticket connection');
  // With two unmuted connections the gateway arbitrates sources; the second
  // ticket client explicitly mutes itself so the uplink path below exercises a
  // unique unmuted connection (H1: unconditional forwarding).
  queryClient.send({ type: 'mute', muted: true });
  await queryClient.waitFor((frame) => frame.type === 'state' && frame.muted === true);
  await waitUntil(() => instance.getUplinkDiagnostics().arbitration.mode === 'single', 2000, 'only one unmuted ticket connection');

  // Uplink: frames produced by the shared UplinkFrameBuilder are accepted and
  // forwarded to host.sendAudioUp as raw PCM16.
  const builder = new UplinkFrameBuilder();
  const frames = builder.push(new Int16Array(1024).fill(123));
  assert.equal(frames.length, 2);
  for (const frame of frames) client.send(frame);
  await waitUntil(() => fake.state.sentAudio.length === 2, 2500, 'uplink frames forwarded');
  assert.equal(fake.state.sentAudio[0].length, 1024);
  assert.equal(fake.state.sentAudio[0].readInt16LE(0), 123);
  assert.equal(fake.state.sentAudio[1].readInt16LE(1022), 123);

  // Downlink: audio -> audioEnd frames reach the ticket client; a chunk at
  // 16 kHz carries its own sampleRate so the browser can schedule it.
  fake.emitAudio({ data: Buffer.alloc(640, 1), sampleRate: 16000, chunkId: 'c-1', runId: 'r-1', turnId: 't-1', last: false });
  const audioFrame = await client.waitFor((frame) => frame.type === 'audio' && frame.chunkId === 'c-1');
  assert.equal(audioFrame.sampleRate, 16000);
  assert.equal(audioFrame.runId, 'r-1');
  assert.equal(audioFrame.turnId, 't-1');
  assert.equal(audioFrame.last, false);
  assert.equal(Buffer.from(audioFrame.data, 'base64').length, 640);
  fake.emitAudio({ data: Buffer.alloc(320, 2), sampleRate: 48000, chunkId: 'c-2', runId: 'r-1', turnId: 't-1', last: true });
  const endFrame = await client.waitFor((frame) => frame.type === 'audioEnd' && frame.runId === 'r-1');
  assert.equal(endFrame.runId, 'r-1');

  // Playback receipts -> host.onPlaybackEvent, then interrupt -> host.interrupt.
  client.send({ type: 'played', runId: 'r-1', turnId: 't-1', chunkId: 'c-1' });
  client.send({ type: 'playedRun', runId: 'r-1', turnId: 't-1' });
  await waitUntil(() => fake.state.playbackEvents.length === 2, 2000, 'playback receipts');
  assert.deepEqual(fake.state.playbackEvents[0], { kind: 'played', runId: 'r-1', turnId: 't-1', chunkId: 'c-1' });
  assert.deepEqual(fake.state.playbackEvents[1], { kind: 'playedRun', runId: 'r-1', turnId: 't-1' });
  client.send({ type: 'interrupt', playedMs: 321, runId: 'r-1', turnId: 't-1' });
  await waitUntil(() => fake.state.interruptions === 1, 2000, 'host.interrupt called');
  const lastEvent = fake.state.playbackEvents[fake.state.playbackEvents.length - 1];
  assert.deepEqual(lastEvent, { kind: 'interrupted', playedMs: 321, runId: 'r-1', turnId: 't-1' });

  // Uplink seq still enforces strict monotonicity on ticket-authenticated sockets.
  const nextSeq = builder.nextSeq;
  client.send({ type: 'audio', seq: nextSeq - 1, data: frames[0].data });
  const errorFrame = await client.waitFor((frame) => frame.type === 'error' && frame.code === 'audio-seq');
  assert.equal(errorFrame.code, 'audio-seq');

  client.ws.close();
  queryClient.ws.close();
  await waitUntil(() => instance.getStats().connections === 0, 2500, 'connections cleaned up');
  assert.equal(instance.getStats().tokenConnections, 0);
  assert.equal(instance.getStats().ticketConnections, 0);
});

test('gateway /audio: ticket on a non-loopback peer is rejected with 403 and NOT consumed', async () => {
  const tickets = new AudioTicketStore();
  const fake = createFakeHost();
  const instance = new RemoteGateway({
    port: 0,
    host: fake.host,
    tokens: createTokenCheck('some-token'),
    audioTickets: tickets,
  });
  // Not started: exercise the upgrade authorization path directly with a
  // socket that claims a remote (Tailscale-range) address.
  const ticket = tickets.issue();
  const written = [];
  const socket = {
    destroyed: false,
    writable: true,
    on() {},
    once() {},
    end(data) {
      written.push(String(data));
      this.destroyed = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  const request = {
    method: 'GET',
    url: '/audio',
    headers: { 'sec-websocket-protocol': `moss-concertante.v1, ticket.${ticket.ticket}` },
    socket: { remoteAddress: '100.100.1.2' },
  };
  await instance.processUpgrade(request, socket, Buffer.alloc(0));
  const response = written.join('');
  assert.match(response, /^HTTP\/1\.1 403 Forbidden/u);
  assert.match(response, /ticket-loopback-only/u);
  // The remote attempt did not burn the ticket: loopback can still redeem it.
  assert.equal(tickets.size, 1);
  assert.equal(tickets.consume(ticket.ticket, { loopback: true }).ok, true);

  // Same request arriving over loopback passes the ticket gate (the upgrade
  // itself fails afterwards because this unstarted instance has no ws server,
  // which is fine — no 403/401 is written).
  const loopbackTicket = tickets.issue();
  const loopbackWritten = [];
  const loopbackSocket = {
    destroyed: false,
    writable: true,
    on() {},
    once() {},
    end(data) {
      loopbackWritten.push(String(data));
      this.destroyed = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  await instance.processUpgrade(
    { method: 'GET', url: '/audio', headers: { 'sec-websocket-protocol': `moss-concertante.v1, ticket.${loopbackTicket.ticket}` }, socket: { remoteAddress: '127.0.0.1' } },
    loopbackSocket,
    Buffer.alloc(0),
  );
  assert.doesNotMatch(loopbackWritten.join(''), /403 Forbidden|401 Unauthorized/u);
  await instance.dispose();
});

test('gateway /audio: long-lived Bearer token path still works alongside tickets and is not one-time', async () => {
  const tickets = new AudioTicketStore();
  const { instance, port, token } = await startGateway({ tickets });
  const base = `ws://127.0.0.1:${port}/audio`;
  // ws library sends the bearer.<token> subprotocol fallback used by browsers.
  const first = await connectClient(base, ['moss-concertante.v1', `bearer.${token}`]);
  assert.ok(first.ws, 'bearer token connection opens');
  await waitUntil(() => instance.getStats().tokenConnections === 1, 2000, 'token connection counted');
  assert.equal(instance.getStats().ticketConnections, 0);
  const second = await connectClient(base, ['moss-concertante.v1', `bearer.${token}`]);
  assert.ok(second.ws, 'the long-lived token can be reused for another connection');
  await waitUntil(() => instance.getStats().tokenConnections === 2, 2000, 'second token connection');
  first.ws.close();
  second.ws.close();
  await waitUntil(() => instance.getStats().connections === 0, 2500, 'token connections cleaned up');
  // Without a token or ticket the upgrade is still 401.
  const anonymous = await connectClient(base, ['moss-concertante.v1']);
  assert.equal(anonymous.rejected, 401);
  // A wrong ticket over loopback is also 401 and does not fall through.
  const badTicket = await connectClient(base, ['moss-concertante.v1', 'ticket.mlga_not_a_real_ticket']);
  assert.equal(badTicket.rejected, 401);
  // Remote-ticket rejection is also enforced over real sockets when only a
  // ticket is offered to the loopback listener? That is allowed (loopback);
  // the non-loopback case is covered above.
  assert.equal(tickets.size, 0);
});

/* -------------------------------------------------------------------------- */
/* A1 (desktop/gateway consumption) — credential-entry reminders               */
/* -------------------------------------------------------------------------- */

test('gateway pushes credential-request frames, replays them on reconnect, updates and resolves them', async () => {
  const tickets = new AudioTicketStore();
  const { instance, fake, port } = await startGateway({ tickets });
  const base = `ws://127.0.0.1:${port}/audio`;

  const first = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  assert.ok(first.ws);

  const notice = {
    requestId: 'cred_1',
    ref: 'SITE_PASSWORD',
    reason: 'need the site password to continue',
    createdAt: 1000,
    lastRequestedAt: 1000,
    notifyCount: 1,
    caller: { sessionId: 's-1', agentId: 'a-1' },
  };
  fake.emitCredentialRequest(notice);
  const pushed = await first.waitFor((frame) => frame.type === 'credential-request');
  assert.deepEqual(pushed.request, notice);
  assert.equal(JSON.stringify(pushed).includes('secret-value'), false);

  // A phone connecting later receives the pending reminder in its snapshot.
  const second = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  assert.ok(second.ws);
  const replayed = await second.waitFor((frame) => frame.type === 'credential-request');
  assert.equal(replayed.request.requestId, 'cred_1');
  assert.equal(replayed.request.ref, 'SITE_PASSWORD');
  assert.equal(replayed.request.reason, notice.reason);
  assert.deepEqual(replayed.request.caller, { sessionId: 's-1', agentId: 'a-1' });

  // A re-push (throttled re-reminder) with a bumped notifyCount updates clients.
  fake.emitCredentialRequest({ ...notice, notifyCount: 2, lastRequestedAt: 2000 });
  const updated = await first.waitFor((frame) => frame.type === 'credential-request' && frame.request.notifyCount === 2);
  assert.equal(updated.request.ref, 'SITE_PASSWORD');
  const secondUpdated = await second.waitFor((frame) => frame.type === 'credential-request' && frame.request.notifyCount === 2);
  assert.equal(secondUpdated.request.notifyCount, 2);

  // Saving / dismissing elsewhere clears it on the host -> resolved broadcast.
  fake.clearCredentialRequest('SITE_PASSWORD');
  const resolved = await first.waitFor((frame) => frame.type === 'credentialRequestResolved');
  assert.deepEqual(resolved, { type: 'credentialRequestResolved', requestId: 'cred_1', ref: 'SITE_PASSWORD' });
  const secondResolved = await second.waitFor((frame) => frame.type === 'credentialRequestResolved');
  assert.equal(secondResolved.requestId, 'cred_1');

  // A connection made after the reminder was cleared gets no reminder frame.
  const third = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  assert.ok(third.ws);
  await delay(80);
  assert.equal(third.frames.some((frame) => frame.type === 'credential-request'), false);

  // Hostile/malformed notices are dropped; oversize reason is bounded again.
  fake.emitCredentialRequest({ requestId: '', ref: 'X', reason: 'r' });
  fake.emitCredentialRequest({ requestId: 'cred_2', ref: '', reason: 'r' });
  await delay(40);
  assert.equal(third.frames.some((frame) => frame.type === 'credential-request'), false);
  fake.emitCredentialRequest({ requestId: 'cred_3', ref: 'OTHER_REF', reason: 'z'.repeat(900), createdAt: 5, lastRequestedAt: 5, notifyCount: 1, caller: {} });
  const bounded = await first.waitFor((frame) => frame.type === 'credential-request' && frame.request.requestId === 'cred_3');
  assert.equal(bounded.request.reason.length, 500);

  // The gateway never invents reminders for a host without the optional hooks:
  // covered by the existing gateway.test.mjs fake host (no pendingCredentialRequests).
  assert.equal(instance.getStats().ticketConnections, 3);
  first.ws.close();
  second.ws.close();
  third.ws.close();
  await waitUntil(() => instance.getStats().connections === 0, 2500, 'reminder clients cleaned up');
});

test('RPC state carries pendingCredentialRequests and credentials.dismissRequest is owner-only', async () => {
  const notice = {
    requestId: 'cred_rpc_1',
    ref: 'MAIL_PASSWORD',
    reason: 'need to sign in',
    createdAt: 10,
    lastRequestedAt: 20,
    notifyCount: 1,
    caller: { sessionId: 's-9' },
  };
  const manager = createFakeManager({ credentialRequests: [notice] });
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });

  const state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.equal(state.value.pendingCredentialRequests.length, 1);
  assert.deepEqual(state.value.pendingCredentialRequests[0], notice);
  assert.deepEqual(state.value.recentTranscript, []);

  const forbidden = await control.handle('credentials.dismissRequest', { ref: 'MAIL_PASSWORD' }, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'moss-concertante/forbidden');
  assert.deepEqual(manager.dismissCalls, []);

  const invalid = await control.handle('credentials.dismissRequest', { ref: '' }, undefined, OWNER);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'moss-concertante/bad-request');
  assert.equal((await control.handle('credentials.dismissRequest', {}, undefined, OWNER)).ok, false);

  const dismissed = await control.handle('credentials.dismissRequest', { ref: 'MAIL_PASSWORD' }, undefined, OWNER);
  assert.equal(dismissed.ok, true);
  assert.deepEqual(dismissed.value, { ref: 'MAIL_PASSWORD', dismissed: true });
  assert.deepEqual(manager.dismissCalls, ['MAIL_PASSWORD']);
  const again = await control.handle('credentials.dismissRequest', { ref: 'MAIL_PASSWORD' }, undefined, OWNER);
  assert.equal(again.ok, true);
  assert.deepEqual(again.value, { ref: 'MAIL_PASSWORD', dismissed: false });
  const after = await control.handle('state', {}, undefined, OWNER);
  assert.deepEqual(after.value.pendingCredentialRequests, []);
  control.dispose();
});

/* -------------------------------------------------------------------------- */
/* A8 — approval arguments are shown in full                                   */
/* -------------------------------------------------------------------------- */

test('approvalFacts keeps complete tool arguments and raw request beyond the old 1200-char clip', () => {
  const longCommand = `echo ${'x'.repeat(6000)}`;
  const bigArgs = { command: longCommand, nested: { list: Array.from({ length: 80 }, (_, index) => `item-${index}`) } };
  const payload = { toolName: 'run_command', callId: 'c-big', reason: 'needs a long command', toolArguments: bigArgs };
  const facts = approvalFacts({
    requestId: 'a_big',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'run_command',
    payload,
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.ok(facts.toolArguments.length > 7000, `toolArguments was clipped: ${facts.toolArguments.length}`);
  assert.ok(!facts.toolArguments.endsWith('…'));
  assert.ok(facts.toolArguments.includes(longCommand), 'the full command survives in the expanded arguments');
  assert.deepEqual(JSON.parse(facts.toolArguments), bigArgs);
  assert.ok(facts.raw.length > 7000, `raw was clipped: ${facts.raw.length}`);
  assert.ok(!facts.raw.endsWith('…'));
  assert.deepEqual(JSON.parse(facts.raw), payload);
  assert.ok(facts.raw.includes(longCommand));

  // Stringified JSON arguments are pretty-printed in full as well.
  const asString = approvalFacts({
    requestId: 'a_str',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'write_file',
    payload: { toolName: 'write_file', callId: 'c-str', toolArguments: JSON.stringify({ content: 'y'.repeat(5000) }) },
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.ok(asString.toolArguments.length > 5000);
  assert.equal(JSON.parse(asString.toolArguments).content, 'y'.repeat(5000));

  // Non-JSON plain text arguments are kept verbatim (not clipped).
  const plain = `first line\n${'z'.repeat(3000)}`;
  const plainArgs = approvalFacts({
    requestId: 'a_plain',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'run_command',
    payload: { toolName: 'run_command', callId: 'c-plain', toolArguments: plain },
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.equal(plainArgs.toolArguments, plain);

  // The single-line preview helper still clips (only the preview).
  assert.equal(oneLine(facts.toolArguments, 160).length, 161);
  assert.equal(clipText('abcdef', 3), 'abc…');
  assert.ok(oneLine(facts.toolArguments, 160).endsWith('…'));

  // displayReason remains a bounded summary in its own compact row.
  const summarized = approvalFacts({
    requestId: 'a_reason',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'x',
    payload: { toolName: 'x', displayReason: { text: 'r'.repeat(3000) } },
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.equal(summarized.displayReason.length, 401);
  assert.ok(summarized.displayReason.endsWith('…'));
});

test('normalizeState carries recentTranscript and drops malformed caption entries', () => {
  const state = normalizeState({
    state: 'attached',
    recentTranscript: [
      { role: 'user', text: 'hello', at: 10 },
      { role: 'assistant', text: 'hi there', at: 20 },
      { role: 'assistant', text: '', at: 30 },
      { role: '', text: 'empty role', at: 30 },
      { role: 'user', text: 'missing at' },
      null,
      'nope',
      { role: 'user', text: 'infinite at', at: Number.POSITIVE_INFINITY },
    ],
  });
  assert.deepEqual(state.recentTranscript, [
    { role: 'user', text: 'hello', at: 10 },
    { role: 'assistant', text: 'hi there', at: 20 },
    { role: 'user', text: 'missing at', at: 0 },
    { role: 'user', text: 'infinite at', at: 0 },
  ]);
  assert.deepEqual(normalizeState({}).recentTranscript, []);
  assert.deepEqual(normalizeState({}).pendingCredentialRequests, []);
  assert.deepEqual(normalizeTranscript(undefined), []);
  const many = Array.from({ length: 60 }, (_, index) => ({ role: 'user', text: `t${index}`, at: index }));
  const capped = normalizeTranscript(many);
  assert.equal(capped.length, 50);
  assert.equal(capped[0].text, 't10');
  assert.equal(capped[49].text, 't59');

  const withReminders = normalizeState({
    pendingCredentialRequests: [
      {
        requestId: 'cred_1',
        ref: 'SITE_PASSWORD',
        reason: 'need the password',
        createdAt: 100,
        lastRequestedAt: 200,
        notifyCount: 2,
        caller: { sessionId: 's1', agentId: 7, callId: 'c1' },
      },
      { requestId: '', ref: 'BAD' },
      { requestId: 'cred_2', ref: '' },
      null,
      'nope',
      { requestId: 'cred_3', ref: 'NO_REASON' },
    ],
  });
  assert.deepEqual(withReminders.pendingCredentialRequests, [
    {
      requestId: 'cred_1',
      ref: 'SITE_PASSWORD',
      reason: 'need the password',
      createdAt: 100,
      lastRequestedAt: 200,
      notifyCount: 2,
      caller: { sessionId: 's1', callId: 'c1' },
    },
    {
      requestId: 'cred_3',
      ref: 'NO_REASON',
      reason: '',
      createdAt: 0,
      lastRequestedAt: 0,
      notifyCount: 0,
      caller: {},
    },
  ]);
});

/* -------------------------------------------------------------------------- */
/* Review fixes: M3 / L1 / L2 / L3 / L4 / L5 / P3-4                            */
/* -------------------------------------------------------------------------- */

test('gateway 凭据提醒实时对账：新连接前 reconcile、host 读取失败跳过本轮、周期兜底 prune', async () => {
  const tickets = new AudioTicketStore();
  const { instance, fake, port } = await startGateway({ tickets, gateway: { tokenRecheckIntervalMs: 30 } });
  const base = `ws://127.0.0.1:${port}/audio`;
  const first = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  assert.ok(first.ws);

  const notice = {
    requestId: 'cred_live_1',
    ref: 'LIVE_PASSWORD',
    reason: 'need it now',
    createdAt: 10,
    lastRequestedAt: 10,
    notifyCount: 1,
    caller: { sessionId: 's1' },
  };
  fake.emitCredentialRequest(notice);
  const pushed = await first.waitFor((frame) => frame.type === 'credential-request' && frame.request.requestId === 'cred_live_1');
  assert.equal(pushed.request.ref, 'LIVE_PASSWORD');

  // Clear the reminder on the host WITHOUT any state/credential notification
  // (e.g. the TTL prune path). A new connection reconciles before its snapshot,
  // and the other connected client still receives the resolved diff.
  fake.state.credentialRequests.delete('cred_live_1');
  const second = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  assert.ok(second.ws);
  const resolved = await first.waitFor((frame) => frame.type === 'credentialRequestResolved' && frame.requestId === 'cred_live_1');
  assert.equal(resolved.ref, 'LIVE_PASSWORD');
  await delay(60);
  assert.equal(
    second.frames.some((frame) => frame.type === 'credential-request' && frame.request.requestId === 'cred_live_1'),
    false,
    'a reminder cleared while offline is not resurrected by the reconnect snapshot',
  );

  // L1: when host.pendingCredentialRequests() throws, the reconcile round is
  // skipped — the known set is retained and nothing is broadcast as resolved.
  const keep = { ...notice, requestId: 'cred_keep', ref: 'KEEP_ME', reason: 'keep me' };
  fake.emitCredentialRequest(keep);
  await first.waitFor((frame) => frame.type === 'credential-request' && frame.request.requestId === 'cred_keep');
  const originalRead = fake.host.pendingCredentialRequests;
  fake.host.pendingCredentialRequests = () => {
    throw new Error('host read failed');
  };
  for (const listener of [...fake.state.stateListeners]) listener(fake.state.callState);
  await delay(90); // several recheck ticks
  assert.equal(
    first.frames.some((frame) => frame.type === 'credentialRequestResolved' && frame.requestId === 'cred_keep'),
    false,
    'a failed host read is not treated as "all reminders cleared"',
  );
  assert.equal(
    second.frames.some((frame) => frame.type === 'credentialRequestResolved' && frame.requestId === 'cred_keep'),
    false,
  );
  // A connection made while the host read is failing still gets the retained
  // known reminder from the gateway's snapshot.
  const third = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  const replayed = await third.waitFor((frame) => frame.type === 'credential-request' && frame.request.requestId === 'cred_keep');
  assert.equal(replayed.request.ref, 'KEEP_ME');

  // Restore the host read and clear the reminder silently: the periodic
  // recheck calls pendingCredentialRequests() (which prunes) and reconciles.
  fake.state.credentialRequests.clear();
  fake.host.pendingCredentialRequests = originalRead;
  const pruned = await first.waitFor((frame) => frame.type === 'credentialRequestResolved' && frame.requestId === 'cred_keep', 2500);
  assert.equal(pruned.ref, 'KEEP_ME');
  first.ws.close();
  second.ws.close();
  third.ws.close();
  await waitUntil(() => instance.getStats().connections === 0, 2500, 'reconcile clients cleaned up');
});

test('gateway 凭据提醒去重（requestId / ref）且快照数量上限 64', async () => {
  const tickets = new AudioTicketStore();
  const { fake, port } = await startGateway({ tickets });
  const base = `ws://127.0.0.1:${port}/audio`;
  const originalRead = fake.host.pendingCredentialRequests;
  let hostList = [];
  fake.host.pendingCredentialRequests = () => hostList.map((notice) => ({ ...notice, caller: { ...notice.caller } }));
  const notice = (requestId, ref, lastRequestedAt) => ({
    requestId, ref, reason: `need ${ref}`, createdAt: 1, lastRequestedAt, notifyCount: 1, caller: {},
  });
  hostList = [
    notice('cred_dup', 'A', 10),
    notice('cred_dup', 'A', 20),
    notice('cred_old', 'B', 5),
    notice('cred_new', 'B', 30),
  ];
  // Trigger a reconcile through a state change (no clients connected yet).
  for (const listener of [...fake.state.stateListeners]) listener(fake.state.callState);
  const first = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  await waitUntil(() => first.frames.length >= 2, 1000, 'deduped snapshot frames');
  const deduped = first.frames.filter((frame) => frame.type === 'credential-request').map((frame) => frame.request);
  assert.equal(deduped.length, 2, 'one reminder per requestId and per ref');
  const byId = new Map(deduped.map((entry) => [entry.requestId, entry]));
  assert.equal(byId.get('cred_dup').lastRequestedAt, 20, 'last occurrence of a requestId wins');
  assert.equal(byId.has('cred_old'), false, 'older reminder for the same ref is dropped');
  assert.equal(byId.get('cred_new').ref, 'B');

  // More than 64 distinct reminders: only the newest 64 are retained.
  hostList = Array.from({ length: 80 }, (_, index) => notice(`cred_${index}`, `REF_${index}`, index));
  for (const listener of [...fake.state.stateListeners]) listener(fake.state.callState);
  const second = await connectClient(base, ['moss-concertante.v1', `ticket.${tickets.issue().ticket}`]);
  await waitUntil(
    () => second.frames.filter((frame) => frame.type === 'credential-request').length >= 64,
    1500,
    'bounded snapshot frames',
  );
  const capped = second.frames.filter((frame) => frame.type === 'credential-request').map((frame) => frame.request.requestId);
  assert.equal(capped.length, 64);
  assert.equal(capped.includes('cred_79'), true);
  assert.equal(capped.includes('cred_16'), true);
  assert.equal(capped.includes('cred_15'), false, 'the 16 oldest reminders are dropped');
  assert.equal(capped.includes('cred_0'), false);
  hostList = [];
  for (const listener of [...fake.state.stateListeners]) listener(fake.state.callState);
  fake.host.pendingCredentialRequests = originalRead;
  first.ws.close();
  second.ws.close();
  await delay(30);
});

test('L2/L3 自动令牌：candidates abort 不 take、settings.set 创建进 pending 可取回、ensureActiveToken 并发单飞', async () => {
  // (a) Aborted gateway.candidates must not consume the pending plaintext.
  const manager = createFakeManager();
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });
  setPendingAutoToken({ token: 'mlg_pending_plain', record: { id: 'auto-1', tokenHash: 'h', label: 'auto', createdAt: 1 } });
  const originalView = manager.getSettingsView.bind(manager);
  let releaseView;
  const viewGate = new Promise((resolve) => {
    releaseView = resolve;
  });
  manager.getSettingsView = async () => {
    await viewGate;
    return originalView();
  };
  const controller = new AbortController();
  const pending = control.handle('gateway.candidates', {}, controller.signal, OWNER);
  controller.abort();
  releaseView();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, 'moss-concertante/cancelled');
  assert.equal(hasPendingAutoToken(), true, 'aborted candidates must not take the plaintext');
  assert.equal(peekPendingAutoToken().token, 'mlg_pending_plain');
  manager.getSettingsView = originalView;
  const first = await control.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(first.ok, true);
  assert.equal(first.value.autoToken.token, 'mlg_pending_plain');
  assert.equal(hasPendingAutoToken(), false);
  assert.equal(peekPendingAutoToken(), null);
  const second = await control.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(second.ok, true);
  assert.equal(second.value.autoToken, null);
  control.dispose();

  // (b) settings.set auto-creates a token AND stores it as pending so a lost
  // response can still be recovered once via gateway.candidates.
  const manager2 = createFakeManager();
  const control2 = new ControlPlane(manager2, { audioTickets: new AudioTicketStore() });
  assert.equal(hasPendingAutoToken(), false);
  const saved = await control2.handle(
    'settings.set',
    { settings: { gateway: { tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' } } },
    undefined,
    OWNER,
  );
  assert.equal(saved.ok, true);
  assert.ok(saved.value.autoToken);
  assert.equal(hasPendingAutoToken(), true, 'settings.set stores the created plaintext as pending');
  const recovered = await control2.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.value.autoToken.token, saved.value.autoToken.token);
  assert.equal(recovered.value.autoToken.record.id, saved.value.autoToken.record.id);
  assert.equal(hasPendingAutoToken(), false);
  const after = await control2.handle('gateway.candidates', {}, undefined, OWNER);
  assert.equal(after.value.autoToken, null);
  control2.dispose();
  clearGatewayRuntime();

  // (b2) Two concurrent settings.set requests on the same control plane share
  // the stable token-admin adapter, so single-flight yields exactly one token.
  const manager3 = createFakeManager();
  const control3 = new ControlPlane(manager3, { audioTickets: new AudioTicketStore() });
  const enable3 = { settings: { gateway: { tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' } } };
  const [savedA, savedB] = await Promise.all([
    control3.handle('settings.set', enable3, undefined, OWNER),
    control3.handle('settings.set', enable3, undefined, OWNER),
  ]);
  assert.equal(savedA.ok, true);
  assert.equal(savedB.ok, true);
  assert.equal(manager3.state.tokens.length, 1, 'concurrent settings.set calls mint only one auto token');
  assert.ok(savedA.value.autoToken);
  if (savedB.value.autoToken) assert.equal(savedB.value.autoToken.token, savedA.value.autoToken.token);
  assert.equal(manager3.state.tokens[0].label, 'auto');
  control3.dispose();
  clearGatewayRuntime();

  // (c) ensureActiveToken is single-flight per store: concurrent callers share
  // one list+create round and mint at most one token.
  let listCalls = 0;
  let releaseList;
  const listGate = new Promise((resolve) => {
    releaseList = resolve;
  });
  const records = [];
  const store = {
    async listTokens() {
      listCalls += 1;
      await listGate;
      return records.map((record) => ({ ...record }));
    },
    async createToken(label) {
      const record = { id: `auto-${records.length + 1}`, tokenHash: `h-${records.length + 1}`, label, createdAt: 1 };
      records.push(record);
      return { token: `mlg_single_${records.length}`, record };
    },
  };
  const concurrent = [ensureActiveToken(store), ensureActiveToken(store), ensureActiveToken(store)];
  releaseList();
  const results = await Promise.all(concurrent);
  assert.equal(listCalls, 1, 'concurrent callers share one listTokens round');
  assert.equal(results[0].record.id, results[1].record.id);
  assert.equal(results[1].record.id, results[2].record.id);
  assert.equal(records.length, 1, 'exactly one auto token was minted');
  assert.equal(await ensureActiveToken(store), null, 'a later call re-evaluates after the flight settled');
  assert.equal(records.length, 1);
});

test('L4 recentTranscript 单条 text 截断到 4096 字符', async () => {
  assert.equal(RECENT_TRANSCRIPT_MAX_TEXT_CHARS, 4096);
  const manager = createFakeManager();
  const control = new ControlPlane(manager, { audioTickets: new AudioTicketStore() });
  const longText = '长'.repeat(10_000);
  manager.emitTranscript({ role: 'assistant', text: longText, at: 123 });
  manager.emitTranscript({ role: 'user', text: 'short', at: 124 });
  const state = await control.handle('state', {}, undefined, OWNER);
  assert.equal(state.ok, true);
  assert.equal(state.value.recentTranscript.length, 2);
  assert.equal(state.value.recentTranscript[0].text.length, 4096);
  assert.equal(state.value.recentTranscript[0].text, longText.slice(0, 4096));
  assert.equal(state.value.recentTranscript[1].text, 'short');
  control.dispose();
});

test('L5 fetchMossVoices 响应体读取有字节上限（流式 body 与 text() fallback 均拦截）', async () => {
  assert.equal(MAX_VOICES_RESPONSE_BYTES, 2 * 1024 * 1024);
  const okFetch = async () => new Response(
    JSON.stringify({ data: [{ id: 'v1', name: 'Voice' }], has_more: false, next_cursor: null }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  const page = await fetchMossVoices({ url: 'https://moss.invalid/v1/audio/voices', apiKey: 'secret-key', fetchImpl: okFetch });
  assert.deepEqual(page.data, [{ id: 'v1', name: 'Voice' }]);
  assert.equal(page.has_more, false);
  assert.equal(page.next_cursor, null);

  const huge = `{"data":[],"pad":"${'x'.repeat(MAX_VOICES_RESPONSE_BYTES + 1024)}"}`;
  // Streamed Response body over the cap.
  const streamFetch = async () => new Response(huge, { status: 200, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    fetchMossVoices({ url: 'https://moss.invalid/v1/audio/voices', apiKey: 'secret-key', fetchImpl: streamFetch }),
    (error) => error.code === 'moss-concertante/voices-unavailable' && /响应超过/u.test(error.message),
  );
  // Simple fetch fake without a body reader: text() result is still capped.
  const textFetch = async () => ({ ok: true, status: 200, text: async () => huge });
  await assert.rejects(
    fetchMossVoices({ url: 'https://moss.invalid/v1/audio/voices', apiKey: 'secret-key', fetchImpl: textFetch }),
    (error) => error.code === 'moss-concertante/voices-unavailable' && /响应超过/u.test(error.message),
  );
  // Auth failures are classified before reading an error body and never echo the key.
  const unauthFetch = async () => new Response('nope', { status: 401 });
  await assert.rejects(
    fetchMossVoices({ url: 'https://moss.invalid/v1/audio/voices', apiKey: 'secret-key-123', fetchImpl: unauthFetch }),
    (error) => error.code === 'moss-concertante/invalid-moss-key' && !String(error.message).includes('secret-key-123'),
  );
  // The API key travels only in the Authorization header, never in the URL.
  let seenUrl = '';
  let seenInit;
  await fetchMossVoices({
    url: 'https://moss.invalid/v1/audio/voices',
    apiKey: 'k-123',
    limit: 10,
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return okFetch();
    },
  });
  assert.equal(seenInit.headers.Authorization, 'Bearer k-123');
  assert.equal(seenUrl.includes('k-123'), false);
  assert.match(seenUrl, /limit=10/u);
});

/* -------------------------------------------------------------------------- */
/* Desktop audio client (browser orchestration with fake WebAudio/WebSocket)  */
/* -------------------------------------------------------------------------- */

function createFakeAudioEnv(options = {}) {
  const events = [];
  const sockets = [];
  const contexts = [];
  const sources = [];
  const workletNodes = [];
  const ticketSignals = [];
  const tracks = { readyState: 'live', stopped: false, stop() { this.stopped = true; this.readyState = 'ended'; } };
  const stream = { getTracks: () => [tracks], getAudioTracks: () => [tracks] };
  let ticketSeq = 0;
  const env = { events, sockets, contexts, sources, workletNodes, tracks, stream, ticketSignals, getUserMediaCalls: 0 };

  class FakeAudioContext {
    constructor() {
      this._kind = contexts.length === 0 ? 'playback' : 'capture';
      contexts.push(this);
      this.destination = { kind: 'destination' };
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.outputLatency = 0;
      this.resumeCalls = 0;
      this.state = 'suspended';
      this.closed = false;
      this.bufferCalls = 0;
      this.audioWorklet = { addModule: async () => { env.events.push(`addModule:${this._kind}`); } };
    }
    async resume() {
      this.resumeCalls += 1;
      env.events.push(`resume:${this._kind}`);
      await Promise.resolve();
      if (this._kind === 'capture' && options.captureResumeState !== undefined && options.captureResumeState !== 'running') {
        this.state = options.captureResumeState;
        return;
      }
      if (this._kind === 'playback' && options.playbackResumeState !== undefined && options.playbackResumeState !== 'running') {
        this.state = options.playbackResumeState;
        return;
      }
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
      this.closed = true;
    }
    createBuffer(channels, length, sampleRate) {
      this.bufferCalls += 1;
      const data = new Float32Array(length);
      return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: () => data };
    }
    createBufferSource() {
      const node = {
        kind: 'source',
        buffer: null,
        onended: null,
        connected: false,
        disconnected: false,
        startedAt: null,
        stopped: false,
        connect() { this.connected = true; },
        disconnect() { this.disconnected = true; },
        start(when) { this.startedAt = when; },
        stop() { this.stopped = true; },
      };
      sources.push(node);
      return node;
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {}, kind: 'media-source' };
    }
  }

  class FakeWorkletNode {
    constructor(context, name) {
      this.context = context;
      this.name = name;
      this.connected = false;
      this.disconnected = false;
      this.port = { onmessage: null, postMessage() {} };
      workletNodes.push(this);
    }
    connect() { this.connected = true; }
    disconnect() { this.disconnected = true; }
  }

  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      this.onclose = null;
      sockets.push(this);
      env.events.push('socket');
    }
    send(data) {
      this.sent.push(typeof data === 'string' ? data : data.toString());
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = { code, reason };
      const handler = this.onclose;
      if (handler) handler(this.closedWith);
    }
    accept() {
      this.readyState = 1;
      this.onopen?.();
    }
    fail() {
      this.readyState = 3;
      this.onerror?.({ type: 'error' });
      this.onclose?.({ code: 1006, reason: '' });
    }
    drop(code = 1006) {
      this.readyState = 3;
      this.onclose?.({ code, reason: '' });
    }
    deliver(frame) {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) });
    }
    frames() {
      return this.sent.map((raw) => JSON.parse(raw));
    }
  }

  const api = {
    async audioTicket(signal) {
      env.events.push('ticket');
      ticketSignals.push(signal);
      const n = ++ticketSeq;
      if (typeof options.ticket === 'function') return options.ticket(n, signal);
      return {
        ok: true,
        value: { ticket: `ticket-${n}`, expiresAt: Date.now() + 60_000, ttlMs: 60_000, port: 18080, running: true, path: '/audio', loopbackOnly: true },
      };
    },
  };
  env.api = api;
  env.mediaDevices = {
    async getUserMedia() {
      env.getUserMediaCalls += 1;
      env.events.push('getUserMedia');
      if (options.getUserMediaError) throw options.getUserMediaError;
      return stream;
    },
  };

  const saved = {
    AudioContext: Object.getOwnPropertyDescriptor(globalThis, 'AudioContext'),
    AudioWorkletNode: Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeWorkletNode;
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: env.mediaDevices, language: 'en-US' }, configurable: true, writable: true });
  env.restore = () => {
    for (const key of ['AudioContext', 'AudioWorkletNode', 'navigator']) {
      const descriptor = saved[key];
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
  env.makeClient = (extra = {}) => createDesktopAudio({
    api,
    createSocket: (url, protocols) => new FakeSocket(url, protocols),
    reconnectBaseDelayMs: 2,
    reconnectMaxDelayMs: 8,
    maxReconnectAttempts: 5,
    random: () => 0.5,
    ...extra,
  });
  return env;
}

test('P1-2/P2-4/P3-1 音频客户端：先恢复播放上下文再握手；指数退避持续重连且首次重连失败后恢复；保留采集/上下文；last:true 不触发 playedRun', async () => {
  assert.equal(RECONNECT_BASE_DELAY_MS, 500);
  assert.equal(RECONNECT_MAX_DELAY_MS, 8000);
  assert.equal(MAX_RECONNECT_ATTEMPTS, 12);
  const env = createFakeAudioEnv();
  try {
    const audio = env.makeClient({ maxReconnectAttempts: 4 });
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => env.sockets.length === 1, 1500, 'first socket created');
    // P3-1: the playback AudioContext was created + resumed BEFORE the WS handshake.
    assert.ok(env.events.includes('resume:playback'), 'playback context resumed');
    assert.ok(env.events.indexOf('resume:playback') < env.events.indexOf('socket'), 'resume happens before the socket handshake');
    assert.equal(env.sockets[0].protocols[1], 'ticket.ticket-1');
    env.sockets[0].accept();
    await starting;
    assert.equal(audio.getSnapshot().phase, 'active');
    assert.equal(env.contexts.length, 2, 'one playback + one capture AudioContext');
    const [playbackContext, captureContext] = env.contexts;
    assert.equal(playbackContext._kind, 'playback');
    assert.equal(captureContext._kind, 'capture');
    assert.equal(env.getUserMediaCalls, 1);
    assert.equal(env.tracks.readyState, 'live');

    // P3-1: a frame arriving right after open is scheduled (playback already ready).
    const frame = (chunkId, last, fill) => ({
      type: 'audio',
      data: Buffer.alloc(640, fill).toString('base64'),
      sampleRate: 16000,
      chunkId,
      runId: 'run-1',
      turnId: 'turn-1',
      last,
    });
    env.sockets[0].deliver(frame('c1', false, 1));
    env.sockets[0].deliver(frame('c2', true, 2));
    assert.equal(audio.getStats().receivedChunks, 2);
    assert.equal(env.sources.length, 2, 'both chunks were scheduled');
    // Natural `ended` events fire: `played` goes out, but `playedRun` must NOT
    // fire from `last:true` alone (P2-4).
    for (const source of env.sources) source.onended?.();
    let frames = env.sockets[0].frames();
    assert.deepEqual(frames.filter((entry) => entry.type === 'played').map((entry) => entry.chunkId), ['c1', 'c2']);
    assert.equal(frames.some((entry) => entry.type === 'playedRun'), false, 'last:true alone must not trigger playedRun');
    env.sockets[0].deliver({ type: 'audioEnd', runId: 'run-1' });
    frames = env.sockets[0].frames();
    assert.deepEqual(frames.filter((entry) => entry.type === 'playedRun'), [{ type: 'playedRun', runId: 'run-1', turnId: 'turn-1' }]);
    assert.equal(audio.getStats().playedRuns, 1);

    // Unexpected socket drop: keep capture + playback contexts warm, reconnect.
    env.sockets[0].drop(1006);
    assert.equal(audio.getSnapshot().phase, 'reconnecting');
    assert.equal(env.tracks.stopped, false, 'capture is kept warm while reconnecting');
    assert.equal(captureContext.closed, false, 'capture AudioContext stays open');
    assert.equal(playbackContext.closed, false, 'playback AudioContext stays warm');
    assert.ok(audio.getStats().reconnectAttempts >= 1);

    // First reconnect attempt fails (socket error) -> the client keeps retrying
    // with exponential backoff instead of failing terminally.
    await waitUntil(() => env.sockets.length === 2, 1500, 'second socket (first reconnect attempt)');
    assert.equal(env.ticketSignals.length, 2, 'a fresh ticket is requested per reconnect attempt');
    env.sockets[1].fail();
    await waitUntil(() => env.sockets.length === 3, 2000, 'third socket (retry after failed reconnect)');
    assert.equal(audio.getSnapshot().phase, 'reconnecting');
    assert.ok(audio.getStats().reconnectAttempts >= 2, 'reconnectAttempts grows across failed attempts');
    assert.equal(env.tracks.stopped, false);
    env.sockets[2].accept();
    await waitUntil(() => audio.getSnapshot().phase === 'active', 2000, 'recovered active after retries');
    assert.equal(audio.getSnapshot().error, null);
    assert.equal(audio.getStats().reconnectAttempts, 0, 'reset after a successful reconnect');
    assert.equal(env.contexts.length, 2, 'AudioContexts were reused, never recreated during reconnect');
    assert.equal(env.getUserMediaCalls, 1, 'existing microphone capture was reused');
    assert.equal(audio.getStats().sentFrames, 0);

    audio.dispose();
    audio.dispose(); // idempotent
    assert.equal(env.tracks.stopped, true, 'dispose tears capture down');
    assert.equal(playbackContext.closed, true);
    assert.equal(captureContext.closed, true);
  } finally {
    env.restore();
  }
});

test('P3-7/P1-2 音频客户端：采集 AudioContext resume 后校验 state；权限拒绝终态；明确鉴权拒绝终态；瞬时 ticket 失败重试恢复', async () => {
  // (a) Capture context never reaches running -> retryable capture error until the attempt cap.
  const envA = createFakeAudioEnv({ captureResumeState: 'suspended' });
  try {
    const audio = envA.makeClient({ maxReconnectAttempts: 2, reconnectBaseDelayMs: 1, reconnectMaxDelayMs: 2 });
    const starting = audio.start({ port: 18080 });
    for (let index = 0; index < 3; index += 1) {
      await waitUntil(() => envA.sockets.length > index, 1500, `capture-retry socket ${index + 1}`);
      envA.sockets[index].accept();
    }
    await waitUntil(() => audio.getSnapshot().phase === 'error', 2500, 'terminal capture error after retries');
    await starting;
    assert.equal(audio.getSnapshot().phase, 'error');
    assert.equal(audio.getSnapshot().error.code, 'capture', 'suspended capture context is an error, not silent success');
    assert.equal(envA.tracks.stopped, true, 'terminal fail tears capture down');
    assert.equal(audio.getStats().reconnectAttempts, 2);
    audio.dispose();
  } finally {
    envA.restore();
  }

  // (b) Microphone permission denial is terminal on the first attempt.
  const denied = Object.assign(new Error('permission denied'), { name: 'NotAllowedError' });
  const envB = createFakeAudioEnv({ getUserMediaError: denied });
  try {
    const audio = envB.makeClient({ maxReconnectAttempts: 4, reconnectBaseDelayMs: 1, reconnectMaxDelayMs: 2 });
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => envB.sockets.length === 1, 1500, 'permission socket');
    envB.sockets[0].accept();
    await starting;
    assert.equal(audio.getSnapshot().phase, 'error');
    assert.equal(audio.getSnapshot().error.code, 'permission');
    await delay(30);
    assert.equal(audio.getSnapshot().phase, 'error');
    assert.equal(envB.sockets.length, 1, 'permission denial never retries');
    assert.equal(envB.ticketSignals.length, 1);
    audio.dispose();
  } finally {
    envB.restore();
  }

  // (c) Explicit authorization rejection from the ticket RPC is terminal.
  const envC = createFakeAudioEnv({
    ticket: async () => ({ ok: false, code: 'moss-concertante/forbidden', message: 'owner only' }),
  });
  try {
    const audio = envC.makeClient({ maxReconnectAttempts: 4, reconnectBaseDelayMs: 1, reconnectMaxDelayMs: 2 });
    await audio.start({ port: 18080 });
    assert.equal(audio.getSnapshot().phase, 'error');
    assert.equal(audio.getSnapshot().error.code, 'ticket');
    await delay(20);
    assert.equal(envC.ticketSignals.length, 1, 'explicit auth denial is not retried');
    assert.equal(envC.sockets.length, 0);
    audio.dispose();
  } finally {
    envC.restore();
  }

  // (d) Transient ticket failures retry with backoff and recover; stop() aborts an in-flight ticket RPC.
  let attempt = 0;
  const envD = createFakeAudioEnv({
    ticket: async () => {
      attempt += 1;
      if (attempt <= 2) throw new Error('control plane temporarily unavailable');
      return {
        ok: true,
        value: { ticket: `recovered-${attempt}`, expiresAt: Date.now() + 60_000, ttlMs: 60_000, port: 18080, running: true, path: '/audio', loopbackOnly: true },
      };
    },
  });
  try {
    const audio = envD.makeClient({ maxReconnectAttempts: 5, reconnectBaseDelayMs: 1, reconnectMaxDelayMs: 4 });
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => envD.sockets.length === 1, 3000, 'socket after transient ticket failures');
    assert.equal(envD.ticketSignals.length, 3);
    envD.sockets[0].accept();
    await starting;
    await waitUntil(() => audio.getSnapshot().phase === 'active', 2500, 'active after transient ticket failures');
    assert.equal(audio.getSnapshot().phase, 'active');
    assert.equal(envD.tracks.stopped, false);
    audio.dispose();
  } finally {
    envD.restore();
  }

  let pendingEnv = null;
  pendingEnv = createFakeAudioEnv({
    ticket: async (_n, signal) => new Promise((resolve) => {
      pendingEnv.ticketSignal = signal;
      signal?.addEventListener('abort', () => resolve({ ok: false, code: 'moss-concertante/cancelled', message: 'aborted' }));
    }),
  });
  try {
    const audio = pendingEnv.makeClient();
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => pendingEnv.ticketSignal !== undefined, 1500, 'ticket RPC started');
    assert.equal(pendingEnv.ticketSignal.aborted, false);
    audio.stop();
    await starting;
    assert.equal(pendingEnv.ticketSignal.aborted, true, 'stop() aborts the in-flight audio.ticket RPC');
    assert.equal(audio.getSnapshot().phase, 'idle');
    audio.dispose();
  } finally {
    pendingEnv.restore();
  }
});

test('P2-3/P3-7 interrupt 只选当前可听 run（多 run 确定性）且 playedMs 扣 outputLatency', async () => {
  const span = (startTime, endTime, extra = {}) => ({ startTime, endTime, played: false, ...extra });
  const runs = [
    { runId: 'future', chunks: [span(5, 6)] },
    { runId: 'already-played', chunks: [span(0, 1, { played: true })] },
    { runId: 'older', chunks: [span(1, 2)] },
    { runId: 'newer', chunks: [span(1.5, 1.8)] },
  ];
  assert.equal(selectInterruptRun(runs, 1.6).runId, 'newer', 'prefers the run currently sounding (newest audible chunk)');
  assert.equal(selectInterruptRun(runs, 1.2).runId, 'older');
  assert.equal(selectInterruptRun(runs, 0.5), undefined, 'nothing audible yet (future runs only)');
  assert.equal(selectInterruptRun(runs, 6.5), undefined, 'future and already-played runs are never selected');
  assert.equal(selectInterruptRun([{ runId: 'a', chunks: [span(1, 2)] }, { runId: 'b', chunks: [span(1, 2)] }], 1.5).runId, 'b', 'equal starts break ties deterministically toward the later run');
  assert.equal(selectInterruptRun([{ runId: 'c', chunks: [span(1, 2, { cancelled: true })] }], 1.5), undefined, 'cancelled chunks are not audible');
  assert.equal(selectInterruptRun(runs, Number.NaN), undefined);

  // P3-7: playedMs in the audible (output) timeline subtracts outputLatency.
  assert.equal(playedMsOfRun([span(0, 1)], 2), 1000, 'render-clock helper stays unchanged');
  assert.equal(playedMsOfRun([span(0, 1)], 1.01), 1000);
  assert.equal(playedMsOfRunAtOutput([span(0, 1)], 1.01, 0.02), 990, 'outputLatency shifts the audible position back by 20ms');
  assert.equal(playedMsOfRunAtOutput([span(0, 1)], 2, 0.02), 1000, 'a fully elapsed chunk still counts its full duration');
  assert.equal(playedMsOfRunAtOutput([span(0, 1)], 0.01, 0.02), 0, 'not yet audible before the latency elapses');
  assert.equal(playedMsOfRunAtOutput([span(0, 1)], 2, Number.NaN), 1000);

  const env = createFakeAudioEnv();
  try {
    const audio = env.makeClient();
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => env.sockets.length === 1, 1500, 'interrupt socket');
    env.sockets[0].accept();
    await starting;
    const context = env.contexts[0];
    context.currentTime = 1.0;
    context.outputLatency = 0.02;
    const frame = (chunkId, runId, samples) => ({
      type: 'audio',
      data: Buffer.alloc(samples * 2, 1).toString('base64'),
      sampleRate: 16000,
      chunkId,
      runId,
      turnId: `t-${runId}`,
      last: false,
    });
    env.sockets[0].deliver(frame('a-1', 'run-a', 8000)); // 1.03 .. 1.53
    env.sockets[0].deliver(frame('a-2', 'run-a', 8000)); // 1.53 .. 2.03 (future at now=1.2)
    env.sockets[0].deliver(frame('b-1', 'run-b', 8000)); // 2.03 .. 2.53 (future at now=1.2)
    context.currentTime = 1.2;
    const result = audio.interrupt();
    // Audible part of run-a at 1.2 render time: min(1.2,1.53)-1.03 = 170ms; minus 20ms outputLatency = 150ms.
    assert.equal(result.playedMs, 150);
    const interrupts = env.sockets[0].frames().filter((entry) => entry.type === 'interrupt');
    assert.deepEqual(interrupts[interrupts.length - 1], { type: 'interrupt', playedMs: 150, runId: 'run-a', turnId: 't-run-a' });

    // A run scheduled entirely in the future is never selected.
    context.currentTime = 0.1;
    env.sockets[0].deliver(frame('f-1', 'run-future', 8000)); // starts at 0.13 (future at now=0.1)
    const second = audio.interrupt();
    assert.equal(second.playedMs, 0);
    const after = env.sockets[0].frames().filter((entry) => entry.type === 'interrupt');
    assert.equal(after.length, interrupts.length + 1);
    assert.deepEqual(after[after.length - 1], { type: 'interrupt', playedMs: 0 });

    // After an interrupt the socket/context stay alive: new audio arriving
    // afterwards is scheduled immediately (not stuck in an unflushed buffer).
    context.currentTime = 0.2;
    const chunksBefore = audio.getStats().receivedChunks;
    const sourcesBefore = env.sources.length;
    env.sockets[0].deliver(frame('p-1', 'run-post', 8000));
    assert.equal(audio.getStats().receivedChunks, chunksBefore + 1);
    assert.equal(env.sources.length, sourcesBefore + 1);
    audio.dispose();
  } finally {
    env.restore();
  }
});

test('H-1/M-4 音频客户端：同 run 多段不永久忽略、audioEnd 后才 playedRun 且每 run 仅一次；打断后迟到帧忽略；audioEnd.dropped>0 taint 该 run 不发 playedRun', async () => {
  const env = createFakeAudioEnv();
  try {
    const audio = env.makeClient();
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => env.sockets.length === 1, 1500, 'h1 socket');
    env.sockets[0].accept();
    await starting;
    const socket = env.sockets[0];
    const frame = (chunkId, runId, last = false) => ({
      type: 'audio',
      data: Buffer.alloc(640, 1).toString('base64'),
      sampleRate: 16000,
      chunkId,
      runId,
      turnId: `t-${runId}`,
      last,
    });
    const playedRunFrames = () => socket.frames().filter((entry) => entry.type === 'playedRun');
    const playedFrames = () => socket.frames().filter((entry) => entry.type === 'played');

    // H-1: segment 1 of run-1 — both chunks schedule; natural ended → played, never playedRun yet.
    socket.deliver(frame('c1', 'run-1'));
    socket.deliver(frame('c2', 'run-1'));
    assert.equal(audio.getStats().receivedChunks, 2);
    env.sources[0].onended?.();
    env.sources[1].onended?.();
    assert.deepEqual(playedFrames().map((entry) => entry.chunkId), ['c1', 'c2']);
    assert.equal(playedRunFrames().length, 0, 'no audioEnd yet → no playedRun');

    // A second segment of the SAME run arrives although the first segment
    // finished (no audioEnd was sent for the segment end): it must still play.
    socket.deliver(frame('c3', 'run-1'));
    assert.equal(audio.getStats().receivedChunks, 3, 'same-run audio keeps being accepted after a segment end');
    env.sources[2].onended?.();
    // The final chunk marked last:true is still only a chunk marker, not the run terminal.
    socket.deliver(frame('c4', 'run-1', true));
    assert.equal(audio.getStats().receivedChunks, 4);
    env.sources[3].onended?.();
    assert.equal(playedRunFrames().length, 0, 'last:true alone must not trigger playedRun');

    // True terminal: audioEnd after all chunks played → exactly one playedRun.
    socket.deliver({ type: 'audioEnd', runId: 'run-1' });
    assert.deepEqual(playedRunFrames(), [{ type: 'playedRun', runId: 'run-1', turnId: 't-run-1' }]);
    assert.equal(audio.getStats().playedRuns, 1);
    assert.deepEqual(playedFrames().map((entry) => entry.chunkId), ['c1', 'c2', 'c3', 'c4']);

    // Defensive H-1: if the server continues the same run AFTER audioEnd, the
    // new audio is played again (run no longer permanently ignored) but
    // playedRun is still sent at most once per run id.
    socket.deliver(frame('c5', 'run-1'));
    assert.equal(audio.getStats().receivedChunks, 5, 'audio arriving after audioEnd re-opens the same run');
    env.sources[4].onended?.();
    socket.deliver({ type: 'audioEnd', runId: 'run-1' });
    assert.equal(playedRunFrames().length, 1, 'playedRun is sent at most once per run id');
    assert.equal(audio.getStats().playedRuns, 1);
    assert.equal(playedFrames().filter((entry) => entry.chunkId === 'c5').length, 1, 'the re-opened segment still reports truthful played receipts');

    // M-4: audioEnd.dropped > 0 taints the run → per-chunk played stays, no playedRun.
    socket.deliver(frame('d1', 'run-drop'));
    socket.deliver(frame('d2', 'run-drop'));
    env.sources[5].onended?.();
    env.sources[6].onended?.();
    socket.deliver({ type: 'audioEnd', runId: 'run-drop', dropped: 2 });
    assert.equal(playedRunFrames().some((entry) => entry.runId === 'run-drop'), false, 'a run that lost audio must never yield playedRun');
    assert.deepEqual(playedFrames().filter((entry) => entry.runId === 'run-drop').map((entry) => entry.chunkId), ['d1', 'd2']);

    // A clean following run is unaffected by the tainted one.
    socket.deliver(frame('e1', 'run-ok'));
    env.sources[7].onended?.();
    socket.deliver({ type: 'audioEnd', runId: 'run-ok' });
    assert.equal(playedRunFrames().filter((entry) => entry.runId === 'run-ok').length, 1);

    // Interrupted/abandoned runs are still permanently ignored (H-1 keeps that).
    socket.deliver(frame('i1', 'run-int'));
    audio.interrupt();
    const receivedBeforeLate = audio.getStats().receivedChunks;
    socket.deliver(frame('i2', 'run-int'));
    assert.equal(audio.getStats().receivedChunks, receivedBeforeLate, 'late audio for an interrupted run is ignored');
    socket.deliver({ type: 'audioEnd', runId: 'run-int' });
    assert.equal(playedRunFrames().some((entry) => entry.runId === 'run-int'), false);

    // A new run after the interrupt plays and reports normally.
    socket.deliver(frame('p1', 'run-post'));
    env.sources[env.sources.length - 1].onended?.();
    socket.deliver({ type: 'audioEnd', runId: 'run-post' });
    assert.deepEqual(playedRunFrames().filter((entry) => entry.runId === 'run-post').map((entry) => entry.runId), ['run-post']);
    audio.dispose();
  } finally {
    env.restore();
  }
});

test('H-1 two-signal 音频客户端：末块 scopeEnd:true（last:false）时全部真实播完即发 playedRun（无需 audioEnd），迟到的 audioEnd 不重复；scopeEnd 先于播完/audioEnd 先到都等全部 played；audioEnd 后同 run 续段可重开但 playedRun 每 run 仍一次；scopeEnd 帧 dropped>0 taint 该 run；旧式仅 audioEnd 仍工作', async () => {
  const env = createFakeAudioEnv();
  try {
    const audio = env.makeClient();
    const starting = audio.start({ port: 18080 });
    await waitUntil(() => env.sockets.length === 1, 1500, 'scopeEnd socket');
    env.sockets[0].accept();
    await starting;
    const socket = env.sockets[0];
    const frame = (chunkId, runId, extra = {}) => ({
      type: 'audio',
      data: Buffer.alloc(640, 1).toString('base64'),
      sampleRate: 16000,
      chunkId,
      runId,
      turnId: `t-${runId}`,
      last: false,
      ...extra,
    });
    const playedRunFrames = () => socket.frames().filter((entry) => entry.type === 'playedRun');
    const playedFrames = () => socket.frames().filter((entry) => entry.type === 'played');
    const playedRunIds = () => playedRunFrames().map((entry) => entry.runId);
    const playedChunkIds = () => playedFrames().map((entry) => entry.chunkId);

    // --- run-scope: c1 + c2(scopeEnd:true, last:false); playedRun fires once every chunk REALLY ended ---
    socket.deliver(frame('c1', 'run-scope'));
    socket.deliver(frame('c2', 'run-scope', { scopeEnd: true }));
    assert.equal(audio.getStats().receivedChunks, 2);
    env.sources[0].onended?.();
    assert.deepEqual(playedChunkIds(), ['c1']);
    assert.deepEqual(playedRunIds(), [], 'scopeEnd never finishes a run while a chunk is still playing');
    env.sources[1].onended?.();
    assert.deepEqual(playedChunkIds(), ['c1', 'c2']);
    assert.deepEqual(playedRunFrames(), [{ type: 'playedRun', runId: 'run-scope', turnId: 't-run-scope' }], 'all chunks played + scopeEnd:true → playedRun WITHOUT waiting for audioEnd');
    assert.equal(audio.getStats().playedRuns, 1);
    // The true-terminal audioEnd arrives AFTER the run already completed via scopeEnd: no duplicate playedRun.
    socket.deliver({ type: 'audioEnd', runId: 'run-scope' });
    assert.equal(playedRunIds().filter((runId) => runId === 'run-scope').length, 1, 'a late audioEnd after a scopeEnd-completed run never duplicates playedRun');
    assert.equal(audio.getStats().playedRuns, 1);

    // --- run-early: audioEnd arrives BEFORE the scopeEnd chunks finished playing ---
    socket.deliver(frame('e1', 'run-early'));
    socket.deliver(frame('e2', 'run-early', { scopeEnd: true }));
    socket.deliver({ type: 'audioEnd', runId: 'run-early' });
    assert.equal(playedRunIds().includes('run-early'), false, 'audioEnd + scopeEnd still wait until every chunk has really finished playing');
    env.sources[2].onended?.();
    assert.equal(playedRunIds().includes('run-early'), false, 'one chunk still playing');
    env.sources[3].onended?.();
    assert.deepEqual(playedRunFrames().filter((entry) => entry.runId === 'run-early'), [{ type: 'playedRun', runId: 'run-early', turnId: 't-run-early' }]);
    socket.deliver({ type: 'audioEnd', runId: 'run-early' });
    assert.equal(playedRunIds().filter((runId) => runId === 'run-early').length, 1, 'duplicate audioEnd is a no-op');

    // --- run-legacy: old server shape (no scopeEnd) still completes on audioEnd after all chunks played ---
    socket.deliver(frame('l1', 'run-legacy'));
    socket.deliver(frame('l2', 'run-legacy', { last: true }));
    env.sources[4].onended?.();
    env.sources[5].onended?.();
    assert.equal(playedRunIds().includes('run-legacy'), false, 'last:true alone never triggers playedRun');
    socket.deliver({ type: 'audioEnd', runId: 'run-legacy' });
    assert.deepEqual(playedRunFrames().filter((entry) => entry.runId === 'run-legacy'), [{ type: 'playedRun', runId: 'run-legacy', turnId: 't-run-legacy' }]);

    // --- run-scope re-opened: same run continues with new audio after scopeEnd + audioEnd ---
    const beforeReopen = audio.getStats().receivedChunks;
    socket.deliver(frame('c3', 'run-scope', { scopeEnd: true }));
    assert.equal(audio.getStats().receivedChunks, beforeReopen + 1, 'continuation audio after scopeEnd/audioEnd re-opens the same run and is played');
    env.sources[6].onended?.();
    assert.equal(playedRunIds().filter((runId) => runId === 'run-scope').length, 1, 'playedRun stays once per run id even after the run re-opens');
    assert.deepEqual(playedChunkIds(), ['c1', 'c2', 'e1', 'e2', 'l1', 'l2', 'c3']);
    assert.equal(audio.getStats().playedRuns, 3);

    // --- M-4 × scopeEnd: the scope-closing frame carries dropped>0 for this connection → taint, no playedRun ---
    socket.deliver(frame('t1', 'run-taint', { scopeEnd: true, dropped: 3 }));
    env.sources[7].onended?.();
    assert.equal(playedRunIds().includes('run-taint'), false, 'a run whose scopeEnd frame reports dropped chunks must never yield playedRun');
    assert.deepEqual(playedFrames().filter((entry) => entry.runId === 'run-taint').map((entry) => entry.chunkId), ['t1'], 'truthful per-chunk played receipt stays for the chunk that really played');
    // The late audioEnd repeats the taint: still no playedRun.
    socket.deliver({ type: 'audioEnd', runId: 'run-taint', dropped: 3 });
    assert.equal(playedRunIds().includes('run-taint'), false);
    // A clean run right after the tainted one is unaffected.
    socket.deliver(frame('k1', 'run-clean', { scopeEnd: true }));
    env.sources[8].onended?.();
    assert.deepEqual(playedRunIds().filter((runId) => runId === 'run-clean'), ['run-clean']);
    assert.equal(audio.getStats().playedRuns, 4);
    socket.deliver({ type: 'audioEnd', runId: 'run-clean' });
    assert.equal(playedRunIds().filter((runId) => runId === 'run-clean').length, 1, 'late audioEnd after completion still deduped');

    audio.dispose();
  } finally {
    env.restore();
  }
});
