/**
 * Host-side multi-client audio source arbitration + two-layer mute (H1/H2/H4).
 *
 * Real node:http + ws servers on ephemeral ports, real WebSocket clients and a
 * fake GatewayHostPort. Covers:
 *  - H1: a UNIQUE unmuted connection is selected unconditionally and every
 *    frame (including zero silence and quiet RMS 40 speech) is forwarded;
 *  - H1/H2: arbitration only runs with >=2 unmuted connections; a challenger
 *    needs sustained voice confirmation (>=4 frames AND >=120 ms real audio);
 *  - a single noise frame never seizes the source (even after the
 *    incumbent's short energy gate has expired); the incumbent keeps
 *    forwarding its voice while a challenger confirms, and withholds its own
 *    silence frames while another connection has live voice evidence;
 *  - a confirmed challenger hands over its real-audio pre-roll (never zeros
 *    synthesized by the gateway); same-talker dual pickup prefers the louder
 *    source instead of swapping on every new onset;
 *  - N1: the relative-energy gate only applies during the short window in
 *    which the incumbent is still producing voice (<=200 ms since its last
 *    voice frame). After that a confirmed challenger takes over immediately
 *    regardless of its (cross-device-incomparable) RMS, and every frame from
 *    its first voice frame reaches the Host;
 *  - N3: preroll is aligned to the current challenge's first voice frame and
 *    covers the worst-case slow confirmation window (>=600 ms);
 *  - H4: per-connection explicit mute, global mute layer inherited by new and
 *    reconnected sockets, global unmute NEVER clears explicit mutes, RPC/HTTP
 *    state mirrors the gateway summary;
 *  - L2: WS `state` frames carry only the receiver's own mute (no full map);
 *  - old clients (no mute frames) stay compatible;
 *  - Android AEC/SCO client-diagnostics whitelist additions.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
// Side-effect only: registers the resolve hook for TypeScript sources.
import './helpers/mock-dsh.mjs';

const { RemoteGateway, AudioTicketStore } = await import('../src/gateway/server.ts');

const TOKEN = 'mlg_test_token_arbitration_0123456789abcdefghij';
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

function createFakeHost({ withMuteBridge = false } = {}) {
  const state = {
    callState: 'attached',
    sentAudio: [],
    muteCalls: [],
    muteReports: [],
    diagReports: [],
    uplinkReports: [],
    stateListeners: new Set(),
    bridge: { handler: null, calls: [] },
  };
  const host = {
    getCallState: () => state.callState,
    sendAudioUp: (pcm) => {
      state.sentAudio.push({ bytes: Buffer.from(pcm), at: Date.now() });
      return { accepted: true };
    },
    onAudioOut: () => () => {},
    onTranscript: () => () => {},
    onStateChange: (cb) => {
      state.stateListeners.add(cb);
      return () => state.stateListeners.delete(cb);
    },
    interrupt: () => {},
    mute: (muted) => {
      state.muteCalls.push(muted);
      // Simulate the production bridge: manager.setMuted() invokes the
      // registered gateway handler and then notifies state listeners.
      if (state.bridge.handler) {
        state.bridge.handler(muted);
        host.__emitState(state.callState);
      }
    },
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => ({}),
    onInteractionResolved: () => () => {},
    onInteractionNew: () => () => {},
    reportGatewayUplinkDiagnostics: (summary) => { state.uplinkReports.push(summary); },
    reportGatewayMuteState: (summary) => { state.muteReports.push(summary); },
    reportClientDiagnostics: (report) => { state.diagReports.push(report); },
  };
  host.__emitState = (next) => {
    state.callState = next;
    for (const cb of [...state.stateListeners]) cb(next);
  };
  if (withMuteBridge) {
    host.setConnectionMuteHandler = (handler) => {
      state.bridge.calls.push(handler === null ? 'unregister' : 'register');
      state.bridge.handler = typeof handler === 'function' ? handler : null;
    };
  }
  return { host, state };
}

async function startGateway(fake, options = {}) {
  const gateway = new RemoteGateway({
    port: 0,
    host: fake.host,
    ...(options.tickets !== undefined ? { audioTickets: options.tickets } : {}),
    tokens: {
      async verifyToken(token) {
        return token === TOKEN ? { id: 'tok-1', tokenHash: 'hash-1', label: 'test', createdAt: 1 } : undefined;
      },
    },
  });
  activeGateways.push(gateway);
  await gateway.start();
  return { gateway, port: gateway.port };
}

function connectClient(port, options = {}) {
  const ws = new WebSocket(
    options.ticket !== undefined
      ? `ws://127.0.0.1:${port}/audio?ticket=${encodeURIComponent(options.ticket)}`
      : `ws://127.0.0.1:${port}/audio`,
    {
    headers: options.ticket !== undefined ? {} : { Authorization: `Bearer ${TOKEN}` },
    perMessageDeflate: false,
    },
  );
  activeSockets.add(ws);
  const all = [];
  const pending = [];
  const waiters = [];
  ws.on('message', (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      frame = { type: '__nonjson__', raw: data.toString() };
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
  const waitFor = (predicate, waitMs = 3000, label = 'frame') => {
    const at = pending.findIndex(predicate);
    if (at >= 0) return Promise.resolve(pending.splice(at, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timeout waiting for ${label}; buffered=[${pending.map((f) => `${f.type}${f.muted === undefined ? '' : `:${String(f.muted)}`}`).join(', ')}]`));
      }, waitMs);
      waiters.push(waiter);
    });
  };
  const client = {
    ws,
    all,
    pending,
    waitFor,
    send(frame) { ws.send(JSON.stringify(frame)); },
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
  return {
    audio(pcm) {
      client.send({ type: 'audio', seq: seq++, data: pcm.toString('base64') });
    },
  };
}

/** Alternating PCM16 tone: RMS == amplitude. */
function tone(size = 1024, amplitude = 2000) {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset + 1 < size; offset += 2) {
    const sample = ((offset / 2) % 2 === 0) ? amplitude : -amplitude;
    buffer.writeInt16LE(sample, offset);
  }
  return buffer;
}

function silence(size = 1024) {
  return Buffer.alloc(size, 0);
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

/**
 * Deterministic wall clock for the voice-detection tests. The gateway stamps
 * frames with Date.now(); patching it lets a test place frames at exact
 * millisecond offsets without depending on setTimeout accuracy under load.
 * Real timers are still used for I/O and polling (waitUntilReal), and the
 * original Date.now is always restored.
 */
async function withScriptedClock(fn) {
  const realDateNow = Date.now;
  let current = realDateNow();
  Date.now = () => current;
  const clock = {
    now: () => current,
    set(at) { current = at; return current; },
    advance(ms) { current += ms; return current; },
  };
  try {
    return await fn(clock);
  } finally {
    Date.now = realDateNow;
  }
}

/** Real-time-bounded wait (unaffected by the scripted Date.now). */
async function waitUntilReal(predicate, timeoutMs = 5000, label = 'condition') {
  const started = performance.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() - started > timeoutMs) throw new Error(`waitUntilReal timeout: ${label}`);
    await delay(2);
  }
}

/** Send one frame at an exact scripted-clock millisecond and wait until processed. */
async function sendAudioAt(gateway, sender, id, frame, clock, at) {
  clock.set(at);
  const before = connDiag(gateway, id).counters.accepted;
  sender.audio(frame);
  await waitUntilReal(() => connDiag(gateway, id).counters.accepted === before + 1, 5000, `frame accepted at t=${at}`);
}

/** Sine waveform whose RMS equals `rmsRms` (PCM16, 500 Hz period = 32 samples). */
function sineWave(size, rmsRms) {
  const buffer = Buffer.alloc(size);
  const amplitude = rmsRms * Math.SQRT2;
  const samples = size / 2;
  for (let i = 0; i < samples; i += 1) {
    buffer.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * i) / 32)), i * 2);
  }
  return buffer;
}

/** RMS of a PCM16 little-endian buffer (for asserting probe signal levels). */
function pcmRms(pcm) {
  let sum = 0;
  const samples = pcm.length / 2;
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * 2);
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

function connDiag(gateway, id) {
  return gateway.getUplinkDiagnostics().connections.find((entry) => entry.id === id);
}

async function httpState(port, token = TOKEN) {
  const response = await fetch(`http://127.0.0.1:${port}/state`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  return response.json();
}

async function readMuteState(port) {
  const state = await httpState(port);
  return { globalMuted: state.globalMuted, mutedConnections: state.mutedConnections };
}

/* -------------------------------------------------------------------------- */
/* A. Source arbitration                                                      */
/* -------------------------------------------------------------------------- */

test('arbitration: single-frame spike cannot preempt an active speaker; incumbent keeps flowing until a louder challenger confirms, then real preroll is handed over', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  assert.equal(typeof a.id, 'number');
  assert.notEqual(a.id, b.id);
  // L2: WS state frames carry only the receiver's own mute; no full connection map.
  assert.equal(b.snapshot.muted, false);
  assert.equal(b.snapshot.explicitMuted, false);
  assert.equal(b.snapshot.globalMuted, false);
  assert.equal(Object.hasOwn(b.snapshot, 'mutedConnections'), false, 'WS state no longer carries mutedConnections');
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const toneA = tone(1024, 2000);
  const toneB = tone(1024, 2500);

  // Multi-connection initial selection requires sustained voice; the whole
  // onset pre-roll is then flushed at once (no frame lost, no zero padding).
  sendA.audio(toneA);
  sendA.audio(toneA);
  sendA.audio(toneA);
  await delay(30);
  assert.equal(fake.state.sentAudio.length, 0, 'initial multi-connection selection waits for confirmation');
  sendA.audio(toneA);
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'A confirmed and pre-roll flushed');
  assert.equal(fake.state.sentAudio.every((entry) => entry.bytes.equals(toneA)), true);
  let diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, a.id);
  assert.equal(diag.arbitration.mode, 'arbitrated');
  assert.equal(diag.arbitration.unmutedConnections, 2);
  assert.equal(diag.arbitration.switchCount, 1);
  assert.equal(typeof diag.arbitration.lastSwitchAt, 'number');
  assert.equal(connDiag(gateway, a.id).selected, true);
  assert.equal(connDiag(gateway, a.id).voiceActive, true);
  assert.equal(connDiag(gateway, b.id).selected, false);

  // B streams digital silence / very low noise: never selected, never forwarded.
  sendB.audio(silence(1024));
  sendB.audio(silence(1024));
  sendB.audio(tone(1024, 5));
  await waitUntil(() => connDiag(gateway, b.id).notSelectedFrames === 3, 2000, 'B low-energy frames dropped by arbitration');
  assert.equal(fake.state.sentAudio.length, 4);
  assert.equal(connDiag(gateway, b.id).voiceFrames, 0, 'silence/RMS 5 noise is not classified as voice');

  // H2 regression: B sends ONE loud frame (amp 2500 > A's 2000). It must not
  // seize the source; A's subsequent frames keep reaching the Host.
  sendB.audio(toneB);
  sendA.audio(tone(1024, 2100));
  sendA.audio(tone(1024, 2200));
  await waitUntil(() => fake.state.sentAudio.length === 6, 2000, 'A keeps flowing after B single-frame spike');
  await delay(40);
  assert.equal(fake.state.sentAudio.length, 6);
  assert.equal(fake.state.sentAudio.some((entry) => entry.bytes.equals(toneB)), false, 'single B noise frame was not forwarded');
  assert.equal(connDiag(gateway, b.id).selected, false);
  assert.equal(connDiag(gateway, b.id).challengeConfirmed, false, 'one frame is not a confirmed challenge');
  diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, a.id);
  assert.equal(diag.arbitration.switchCount, 1);

  // A new sustained B burst: 3 voice frames (96 ms audio) are NOT enough to
  // confirm; only after 4 frames (128 ms) does the confirming frame trigger
  // the switch, flushing B's real pre-roll together in original order.
  await delay(160); // the earlier single spike is stale and cannot contribute
  sendB.audio(toneB);
  sendB.audio(toneB);
  sendB.audio(toneB);
  await delay(180);
  assert.equal(connDiag(gateway, b.id).selected, false, '3 voice frames (96 ms) are still below confirmation');
  assert.equal(fake.state.sentAudio.length, 6);
  sendB.audio(toneB);
  sendB.audio(toneB);
  sendB.audio(toneB);
  sendB.audio(toneB);
  await waitUntil(() => connDiag(gateway, b.id).selected === true, 2000, 'B selected after confirmation');
  await waitUntil(() => fake.state.sentAudio.length >= 10, 2000, 'B pre-roll flushed on handover');
  const bFrames = fake.state.sentAudio.slice(6);
  assert.ok(bFrames.length >= 4, 'the four confirmed B frames are all handed over');
  assert.equal(bFrames.slice(-4).every((entry) => entry.bytes.equals(toneB)), true, 'confirmed B frames forwarded in order');
  const sentByB = new Set([silence(1024), tone(1024, 5), toneB].map((buffer) => buffer.toString('hex')));
  assert.equal(bFrames.every((entry) => sentByB.has(entry.bytes.toString('hex'))), true, 'pre-roll contains only real B frames');
  assert.equal(bFrames.every((entry) => entry.bytes.length === 1024), true, 'no silence was padded/truncated by the gateway');
  diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.switchCount, 2);
  assert.equal(connDiag(gateway, b.id).selected, true);
  assert.equal(connDiag(gateway, a.id).selected, false);
  // Counters still satisfy accepted = forwarded + droppedByMute + droppedByArbitration.
  for (const id of [a.id, b.id]) {
    const entry = connDiag(gateway, id);
    assert.equal(entry.counters.accepted, entry.counters.forwardedToHost + entry.counters.droppedByMute + entry.counters.droppedByArbitration);
  }
  await waitUntil(
    () => fake.state.uplinkReports.some((report) => report.arbitration.selectedConnectionId === b.id),
    2500,
    'Host uplink diagnostics report carries the new selected source',
  );
});

test('H1: the only unmuted connection (RMS 40 quiet speech + zero frames) is selected unconditionally and every frame reaches the Host', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const sendA = makeSender(a);
  const quiet = tone(1024, 40); // RMS 40 = -58 dBFS, below the old fixed 64 threshold
  const silenceFrame = silence(1024);
  const frames = [quiet, silenceFrame, quiet, quiet, silenceFrame, quiet, quiet];

  // The regression scenario from review H1: one connection, 5 quiet frames.
  for (const frame of frames) sendA.audio(frame);
  await waitUntil(() => fake.state.sentAudio.length === frames.length, 2000, 'unique connection frames forwarded');
  assert.equal(fake.state.sentAudio.length, frames.length, 'quiet/zero frames from the only unmuted source are not dropped');
  for (let i = 0; i < frames.length; i += 1) {
    assert.equal(fake.state.sentAudio[i].bytes.equals(frames[i]), true, `frame ${i} forwarded unchanged`);
  }
  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.mode, 'single');
  assert.equal(diag.arbitration.unmutedConnections, 1);
  assert.equal(diag.arbitration.selectedConnectionId, a.id);
  assert.equal(diag.arbitration.switchCount, 1);
  assert.equal(diag.forwardedToHost, frames.length);
  assert.equal(diag.droppedByArbitration, 0);
  const entry = connDiag(gateway, a.id);
  assert.equal(entry.selected, true);
  assert.equal(entry.voiceFrames, 5, 'adaptive detector classifies RMS 40 speech as voice');
  assert.ok(entry.lastRms > 0 && entry.lastRms < 64, 'diagnostics expose the real frame RMS');
  assert.ok(entry.speechRms !== null && Math.abs(entry.speechRms - 40) < 4, 'diagnostics expose quiet-speech RMS');
  assert.equal(typeof entry.noiseFloorRms, 'number');
});

test('arbitration: with two connections all-zero streams are never selected; a quiet (RMS 40) multi-connection speaker is confirmed and forwarded; closing the other connection makes the survivor unique and unconditional', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);

  // Both only send zeros: nothing is forwarded and nobody is selected.
  sendA.audio(silence(1024));
  sendA.audio(silence(1024));
  sendB.audio(silence(1024));
  await waitUntil(() => connDiag(gateway, a.id).notSelectedFrames >= 2 && connDiag(gateway, b.id).notSelectedFrames >= 1, 2000, 'all-zero multi frames counted as not selected');
  assert.equal(fake.state.sentAudio.length, 0);
  let diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, null);
  assert.equal(diag.arbitration.mode, 'arbitrated');
  assert.equal(diag.arbitration.switchCount, 0);
  for (const id of [a.id, b.id]) {
    const entry = connDiag(gateway, id);
    assert.equal(entry.selected, false);
    assert.equal(entry.voiceActive, false);
    assert.equal(entry.lastVoiceAt, null);
  }

  // B says a quiet word (RMS ~40 with real frame-to-frame variance, old fixed
  // threshold 64 would never see it). A flat RMS 40 stream is stationary noise
  // under the warm-up rule; dynamic quiet speech must still be accepted.
  const quietB = [48, 38, 50, 36].map((amplitude) => tone(1024, amplitude));
  sendB.audio(quietB[0]);
  sendB.audio(quietB[1]);
  sendB.audio(quietB[2]);
  await delay(20);
  assert.equal(connDiag(gateway, b.id).selected, false, 'multi-connection voice needs confirmation');
  sendB.audio(quietB[3]);
  await waitUntil(() => connDiag(gateway, b.id).selected === true, 2000, 'quiet B confirmed and selected');
  await waitUntil(() => fake.state.sentAudio.length >= 4, 2000, 'quiet B pre-roll flushed');
  const quietSent = fake.state.sentAudio.slice(-4);
  assert.equal(
    quietSent.every((entry, index) => entry.bytes.equals(quietB[index])),
    true,
    'RMS ~40 dynamic multi-connection speech reaches the Host from its first frame, in order',
  );
  diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.switchCount, 1);

  // A's all-zero stream stays dropped while B is selected.
  const aDroppedBefore = connDiag(gateway, a.id).notSelectedFrames;
  sendA.audio(silence(1024));
  sendA.audio(silence(1024));
  await waitUntil(() => connDiag(gateway, a.id).notSelectedFrames >= aDroppedBefore + 2, 2000, 'A zeros keep dropping');
  assert.equal(connDiag(gateway, a.id).lastVoiceAt, null);
  assert.equal(connDiag(gateway, a.id).voiceActive, false);

  // B leaves: A becomes the ONLY unmuted connection. H1 now selects it
  // unconditionally and forwards its frames, including zero silence.
  const beforeClose = fake.state.sentAudio.length;
  b.close();
  await waitUntil(() => gateway.getStats().connections === 1, 2000, 'B closed');
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'unique survivor selected on close');
  // The hand-off may already have flushed A's buffered real frames; measure
  // the new baseline before sending the two fresh frames.
  const baseAfterUnique = fake.state.sentAudio.length;
  sendA.audio(silence(1024));
  const quietA = tone(1024, 40);
  sendA.audio(quietA);
  await waitUntil(() => fake.state.sentAudio.length === baseAfterUnique + 2, 2000, 'unique A zero + quiet frames forwarded');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(quietA), true);
  diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.mode, 'single');
  assert.equal(diag.arbitration.unmutedConnections, 1);
  assert.equal(diag.arbitration.selectedConnectionId, a.id);
  assert.equal(diag.arbitration.switchCount, 2, 'null -> B, then B -> A after close');
});

test('N1 regression: after the incumbent stops speaking (keeps sending zero frames), a confirmed quieter challenger takes over within the short energy-gate window and every frame from its first voice frame reaches the Host', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const frameBytes = 640; // 20 ms PCM16 @ 16 kHz
  const aVoice = tone(frameBytes, 3000);
  const bVoice = tone(frameBytes, 1200); // 1200 < 3000 * 1.15: no energy advantage
  const zero = silence(frameBytes);

  // A speaks for ~300 ms at real-time pace and becomes the incumbent.
  for (let i = 0; i < 15; i += 1) {
    sendA.audio(aVoice);
    await delay(20);
  }
  await waitUntil(
    () => fake.state.sentAudio.filter((entry) => entry.bytes.equals(aVoice)).length === 15,
    2000,
    'A voice (amp 3000) selected and forwarded',
  );
  const lastAVoiceAt = fake.state.sentAudio.filter((entry) => entry.bytes.equals(aVoice)).at(-1).at;
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, a.id);

  // A stops talking like an Android client that keeps streaming digital
  // silence; B immediately starts a long, quieter speech burst.
  let keepAZeros = true;
  const aZerosLoop = (async () => {
    while (keepAZeros) {
      sendA.audio(zero);
      await delay(20);
    }
  })();
  for (let i = 0; i < 100; i += 1) {
    sendB.audio(bVoice);
    await delay(20);
  }
  keepAZeros = false;
  await aZerosLoop;
  await delay(120);

  // Every one of B's 100 voice frames from its very first frame must reach
  // the Host (the old 1.2 s hold let A's zeros flow and lost B's first 27).
  const bForwarded = fake.state.sentAudio.filter((entry) => entry.bytes.equals(bVoice));
  assert.equal(bForwarded.length, 100, 'B loses zero frames from its first voice frame (100/100 forwarded)');
  const firstBIndex = fake.state.sentAudio.findIndex((entry) => entry.bytes.equals(bVoice));
  assert.ok(firstBIndex >= 0, 'B reached the Host');
  const latencyMs = fake.state.sentAudio[firstBIndex].at - lastAVoiceAt;
  assert.ok(latencyMs >= 0, `first B frame is after A's last voice frame (observed ${String(latencyMs)} ms)`);
  assert.ok(latencyMs < 400, `first B frame reaches the Host <400 ms after A stopped voice (observed ${String(latencyMs)} ms)`);
  // After the first B frame the Host receives B's frames only, in order: no
  // A zero frames interleaved and no B frame missing/duplicated.
  const afterFirstB = fake.state.sentAudio.slice(firstBIndex);
  assert.equal(afterFirstB.length, 100, 'Host receives exactly B\'s 100 frames from handover onward');
  assert.equal(afterFirstB.every((entry) => entry.bytes.equals(bVoice)), true, 'B frames arrive in order from the first voice frame with no stale A zero frames between them');

  // MOSS must not first hear a long silent run from A: A's zero frames that
  // arrive while B has live voice evidence are withheld. Only the tiny gap
  // before B's first frame can still be forwarded.
  const aZerosAfterStop = fake.state.sentAudio.filter((entry) => entry.at >= lastAVoiceAt && entry.bytes.equals(zero));
  assert.ok(aZerosAfterStop.length <= 5, `A zero frames forwarded after stop are minimal (observed ${String(aZerosAfterStop.length)} x 20 ms)`);

  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.switchCount, 2, 'A initial selection, then handover to B');
  const bDiag = connDiag(gateway, b.id);
  assert.equal(bDiag.counters.accepted, 100);
  assert.equal(bDiag.counters.forwardedToHost, 100);
  assert.equal(bDiag.counters.droppedByArbitration, 0, 'B loses zero frames to arbitration');
  const aDiag = connDiag(gateway, a.id);
  assert.equal(
    aDiag.counters.accepted,
    aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration,
    'counter invariant still holds when incumbent zero frames are withheld',
  );
});

test('N3 regression: slow-paced challenger (20 ms frames every 65 ms, deterministic clock) keeps its first frame through a >300 ms confirmation window and all 8 real frames are forwarded in order', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aTone = tone(1024, 2500); // 32 ms frames, 4 x 32 = 128 ms confirms A
  const bTone = tone(640, 1200); // 20 ms frames, slower and quieter than A

  await withScriptedClock(async (clock) => {
    // A speaks alone and is selected, then goes silent.
    for (let i = 0; i < 4; i += 1) await sendAudioAt(gateway, sendA, a.id, aTone, clock, i * 20);
    await waitUntilReal(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected first');
    const baseline = fake.state.sentAudio.length;
    // B starts 940 ms after A's last voice frame: the short energy gate has
    // expired and the pacing is exact (no timer jitter under load).
    const bStart = 1000;
    const sendTimes = [];
    for (let i = 0; i < 8; i += 1) {
      const at = bStart + i * 65;
      sendTimes.push(at);
      await sendAudioAt(gateway, sendB, b.id, bTone, clock, at);
    }
    assert.ok(sendTimes.at(-1) - sendTimes[0] > 300, 'slow pacing spans more than the old 300 ms preroll wall cap');
    await waitUntilReal(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === b.id, 5000, 'slow but confirmed B selected');
    await waitUntilReal(() => fake.state.sentAudio.length >= baseline + 8, 5000, 'all slow-paced real B frames handed over');
    const after = fake.state.sentAudio.slice(baseline);
    assert.equal(after.length, 8, 'all 8 slow-paced B frames forwarded (old wall-clock trim delivered only 7/8)');
    assert.equal(after.every((entry) => entry.bytes.equals(bTone)), true, 'first-to-last B frames arrive unchanged and in order');
    const bDiag = connDiag(gateway, b.id);
    assert.equal(bDiag.counters.accepted, 8);
    assert.equal(bDiag.counters.forwardedToHost, 8);
    assert.equal(bDiag.counters.droppedByArbitration, 0);
    assert.equal(bDiag.voiceFrames, 8);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, b.id);
  });
});

test('M1 regression: after long dual pickup blocked by the 1.15x energy gate, handover replays at most a 200 ms tail and does not re-send audio already delivered from the incumbent', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const FRAME_MS = 20;
  const frameBytes = 640; // 20 ms PCM16 @ 16 kHz
  const bLoud = tone(frameBytes, 3000);
  // A is quieter than B * 1.15 (3450), so while B keeps speaking A's confirmed
  // challenge is blocked by the energy gate. Every A frame is individually
  // identifiable (RMS == amplitude) so a flushed pre-roll frame can be mapped
  // back to the exact tick it was sent on. The amplitude alternates ±25% around
  // ~1000 (real dynamic envelope); a flat line would be stationary warm-up noise.
  const aFrames = [];
  const aIndexByHex = new Map();
  for (let i = 0; i < 160; i += 1) {
    const frame = tone(frameBytes, Math.round((1000 + i) * (i % 2 === 0 ? 0.75 : 1.25)));
    aFrames.push(frame);
    aIndexByHex.set(frame.toString('hex'), i);
  }

  // Phase 1: A (~1000) speaks alone and is selected first (6 x 20 ms = 120 ms).
  for (let i = 0; i < 6; i += 1) {
    sendA.audio(aFrames[i]);
    await delay(FRAME_MS);
  }
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected first');
  assert.equal(fake.state.sentAudio.length, 6, 'A initial burst was forwarded');

  // One 20 ms tick: A always speaks; B joins it on paired ticks. The A frame
  // index equals its send tick.
  let nextIndex = 6;
  let lastBIndex = -1;
  const tick = async (withB) => {
    sendA.audio(aFrames[nextIndex]);
    if (withB) {
      sendB.audio(bLoud);
      lastBIndex = nextIndex;
    }
    nextIndex += 1;
    await delay(FRAME_MS);
  };

  // Phase 2: B (3000) confirms with an energy advantage over the still-
  // speaking A and takes the uplink.
  for (let i = 0; i < 16 && gateway.getUplinkDiagnostics().arbitration.selectedConnectionId !== b.id; i += 1) {
    await tick(true);
  }
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, b.id, 'louder B confirms and takes over while A is still speaking');
  assert.equal(connDiag(gateway, a.id).selected, false);

  // Phase 3: long dual pickup (~1.9 s). Both keep sending every tick; B stays
  // the incumbent, A's challenge stays confirmed but gate-blocked for >1.6 s
  // and its pre-roll would grow to the full 600 ms cap without the M1 fix.
  const dualStartIndex = nextIndex;
  let dualConfirmedAt = null;
  for (let i = 0; i < 96; i += 1) {
    await tick(true);
    if (dualConfirmedAt === null && connDiag(gateway, a.id).challengeConfirmed === true) dualConfirmedAt = nextIndex - 1;
  }
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, b.id, 'B keeps the uplink during long dual pickup (no ping-pong)');
  const aBlocked = connDiag(gateway, a.id);
  assert.equal(aBlocked.selected, false);
  assert.equal(aBlocked.challengeConfirmed, true, 'A is confirmed while blocked by the energy gate');
  assert.ok(dualConfirmedAt !== null, 'A reached confirmation during the dual-pickup phase');
  const blockedMs = (lastBIndex - dualConfirmedAt) * FRAME_MS;
  assert.ok(blockedMs >= 1600, `A stayed confirmed and gate-blocked for >=1.6 s (observed ${String(blockedMs)} ms, ${String(lastBIndex - dualConfirmedAt)} ticks after confirmation at index ${String(dualConfirmedAt)}, dual phase from index ${String(dualStartIndex)})`);

  // Phase 4: B stops sending; A keeps sending ~1000-level speech. The energy
  // gate expires 200 ms after B's last voice frame, then A takes over.
  for (let i = 0; i < 18; i += 1) await tick(false);
  const lastAIndex = nextIndex - 1;
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A takes over after B stops');
  await delay(100);
  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, a.id);
  assert.equal(diag.arbitration.switchCount, 3, 'A initial selection, B takeover, A handover');

  // A frames delivered after B's first forwarded frame are the handover
  // pre-roll followed by A's live frames.
  const firstBPosition = fake.state.sentAudio.findIndex((entry) => entry.bytes.equals(bLoud));
  assert.ok(firstBPosition > 0, 'B frames reached the Host as incumbent');
  const aDelivered = [];
  for (const entry of fake.state.sentAudio.slice(firstBPosition)) {
    const index = aIndexByHex.get(entry.bytes.toString('hex'));
    if (index !== undefined) aDelivered.push({ at: entry.at, index });
  }
  assert.ok(aDelivered.length > 0, 'A handover frames reached the Host');
  // The pre-roll is flushed synchronously in one call, so every flushed frame
  // carries the same Host arrival millisecond; later live frames arrive per tick.
  const flushAt = aDelivered[0].at;
  const flushed = aDelivered.filter((entry) => entry.at === flushAt);
  const flushedMs = flushed.length * FRAME_MS;
  const overlapFrames = flushed.filter((entry) => entry.index <= lastBIndex);
  const overlapMs = overlapFrames.length * FRAME_MS;
  assert.ok(
    flushedMs <= 200,
    `handover pre-roll stays within the 200 ms budget (got ${String(flushed.length)} frames = ${String(flushedMs)} ms; indices ${String(flushed.map((entry) => entry.index).join(','))})`,
  );
  assert.ok(
    overlapMs <= 200,
    `flushed pre-roll does not re-send the >200 ms already delivered from B (overlap ${String(overlapMs)} ms = ${String(overlapFrames.length)} frames of indices ${String(overlapFrames.map((entry) => entry.index).join(','))}; B stopped at A index ${String(lastBIndex)})`,
  );
  // From the first flushed frame to the last sent frame, A's audio is handed
  // over + forwarded exactly once, in order, without duplicates or gaps.
  for (let i = 1; i < aDelivered.length; i += 1) {
    assert.equal(aDelivered[i].index, aDelivered[i - 1].index + 1, 'A handover + live frames are contiguous, in order and not duplicated');
  }
  assert.equal(aDelivered.at(-1).index, lastAIndex, 'A\'s last frame reached the Host');
  for (const id of [a.id, b.id]) {
    const entry = connDiag(gateway, id);
    assert.equal(entry.counters.accepted, entry.counters.forwardedToHost + entry.counters.droppedByMute + entry.counters.droppedByArbitration);
  }
});

/**
 * L1: a sparse challenger (1 voice frame in every `voiceEvery` frames) is
 * confirmed by real audio duration, not by wall time. Run `frameCount` frames
 * through a real gateway after the incumbent stopped, and return what the Host
 * received at handover.
 */
async function runSparseChallengerCase({ frameBytes, frameCount, voiceEvery }) {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aTone = tone(1024, 2500);
  for (let i = 0; i < 4; i += 1) sendA.audio(aTone);
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected first');
  // A stops sending entirely: past the 200 ms short gate a confirmed B takes over.
  await delay(260);
  const baseline = fake.state.sentAudio.length;
  const frames = [];
  for (let i = 0; i < frameCount; i += 1) {
    // Voice frames are unique (amplitude encodes the index) so every one of
    // them can be located in the delivered stream.
    frames.push(i % voiceEvery === 0 ? tone(frameBytes, 1100 + i) : silence(frameBytes));
  }
  // No wall-clock pacing: confirmation is driven by real audio duration and
  // keeping all frames inside one 120 ms delivery gap avoids timing flakiness.
  for (const frame of frames) sendB.audio(frame);
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === b.id, 2000, 'sparse-pattern B confirmed and selected');
  await waitUntil(() => fake.state.sentAudio.length > baseline, 2000, 'B pre-roll handed over');
  await delay(60);
  const delivered = fake.state.sentAudio.slice(baseline).map((entry) => entry.bytes.toString('hex'));
  return { fake, gateway, b, frames, delivered };
}

test('L1 regression: sparse challenger (10 ms frames, 1 voice in 6) overflows the 600 ms pre-roll but keeps its challenge-start voice frame by evicting non-voice frames first', async () => {
  // 67 x 10 ms = 670 ms of real audio; voice at 0,6,...,66 (12 x 10 ms = 120 ms
  // is exactly the confirmation threshold). Flat oldest-first trimming shifted
  // out indices 0..6 (including the first two voice frames).
  const { gateway, b, frames, delivered } = await runSparseChallengerCase({ frameBytes: 320, frameCount: 67, voiceEvery: 6 });
  const sentHex = frames.map((frame) => frame.toString('hex'));
  const voiceHex = frames.filter((_, index) => index % 6 === 0).map((frame) => frame.toString('hex'));
  assert.equal(voiceHex.length, 12);
  // Only the 7 oldest non-voice frames (indices 1,2,3,4,5,7,8) exceed the 600 ms budget.
  const evicted = new Set([1, 2, 3, 4, 5, 7, 8]);
  const expected = sentHex.filter((_, index) => !evicted.has(index));
  assert.equal(delivered.length, 60, '600 ms of real audio handed over');
  assert.equal(delivered[0], sentHex[0], 'the challenge-start voice frame is the first frame handed over (not trimmed)');
  assert.equal(
    voiceHex.every((hex) => delivered.includes(hex)),
    true,
    'all 12 voice frames of the confirmation window, including both challenge-start voice frames, reached the Host',
  );
  assert.equal(delivered.join('|'), expected.join('|'), 'delivered frames are the retained sparse sequence in original order');
  const bDiag = connDiag(gateway, b.id);
  assert.equal(bDiag.counters.accepted, 67);
  assert.equal(bDiag.counters.forwardedToHost, 60);
  assert.equal(bDiag.counters.droppedByArbitration, 7, 'the 7 evicted frames are all non-voice');
  assert.equal(bDiag.counters.accepted, bDiag.counters.forwardedToHost + bDiag.counters.droppedByMute + bDiag.counters.droppedByArbitration);
});

test('L1 regression (20 ms frames): sparse challenger overflowing 600 ms at confirmation keeps its first voice frame', async () => {
  // 31 x 20 ms = 620 ms of real audio; voice at 0,6,...,30 (6 x 20 ms = 120 ms confirms).
  // Flat oldest-first trimming dropped index 0, the first voice frame.
  const { gateway, b, frames, delivered } = await runSparseChallengerCase({ frameBytes: 640, frameCount: 31, voiceEvery: 6 });
  const sentHex = frames.map((frame) => frame.toString('hex'));
  const voiceIndexes = [0, 6, 12, 18, 24, 30];
  const expected = sentHex.filter((_, index) => index !== 1);
  assert.equal(delivered.length, 30, 'only the single oldest non-voice frame (index 1) is evicted to fit 600 ms');
  assert.equal(delivered[0], sentHex[0], 'the challenge-start voice frame is retained');
  for (const index of voiceIndexes) {
    assert.equal(delivered.includes(sentHex[index]), true, `voice frame ${String(index)} reached the Host`);
  }
  assert.equal(delivered.join('|'), expected.join('|'), 'delivered frames are the retained sparse sequence in original order');
  const bDiag = connDiag(gateway, b.id);
  assert.equal(bDiag.counters.accepted, 31);
  assert.equal(bDiag.counters.forwardedToHost, 30);
  assert.equal(bDiag.counters.droppedByArbitration, 1, 'only the oldest non-voice frame was dropped');
  assert.equal(bDiag.counters.accepted, bDiag.counters.forwardedToHost + bDiag.counters.droppedByMute + bDiag.counters.droppedByArbitration);
});

test('same-talker dual pickup: the higher-energy source wins; while the incumbent keeps refreshing lastVoiceAt (both mics pick up the same talker), the short energy gate blocks a near-equal challenger for longer than the gate window', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  // Dynamic quiet speech around RMS ~1000 (flat lines are stationary warm-up noise).
  const quietA = [800, 1200, 850, 1150].map((amplitude) => tone(1024, amplitude));
  const loudB = tone(1024, 3000);

  for (let i = 0; i < quietA.length; i += 1) sendA.audio(quietA[i]);
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected first');
  const beforeB = fake.state.sentAudio.length;
  for (let i = 0; i < 4; i += 1) sendB.audio(loudB);
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === b.id, 2000, 'louder B wins after confirmation');
  await waitUntil(() => fake.state.sentAudio.length > beforeB, 2000, 'B pre-roll handed over');
  assert.equal(connDiag(gateway, b.id).selected, true);
  assert.equal(connDiag(gateway, a.id).selected, false);

  // Simultaneous dual pickup of the SAME talker for ~600 ms (well past the
  // short 200 ms energy gate): incumbent B keeps sending voice every ~20 ms
  // (lastVoiceAt continuously refreshed), while A sends frames at 3300 RMS —
  // louder than B's 3000 but below B's 1.15x advantage threshold (3450). A's
  // challenge confirms, but must never steal the source: no ping-pong.
  const baseline = fake.state.sentAudio.length;
  const bLastVoiceBefore = connDiag(gateway, b.id).lastVoiceAt;
  const nearEqual = tone(1024, 3300);
  let sending = true;
  let bFrames = 0;
  const bLoop = (async () => {
    while (sending) { sendB.audio(loudB); bFrames += 1; await delay(20); }
  })();
  const aLoop = (async () => {
    while (sending) { sendA.audio(nearEqual); await delay(20); }
  })();
  await delay(600);
  sending = false;
  await Promise.all([aLoop, bLoop]);
  await waitUntil(
    () => fake.state.sentAudio.slice(baseline).filter((entry) => entry.bytes.equals(loudB)).length === bFrames,
    2000,
    'all incumbent B frames forwarded during simultaneous pickup',
  );
  const forwardedDuring = fake.state.sentAudio.slice(baseline);
  assert.equal(forwardedDuring.length, bFrames, 'only the incumbent B mic is forwarded during simultaneous pickup (no challenger leakage/interleaving)');
  assert.equal(forwardedDuring.every((entry) => entry.bytes.equals(loudB)), true);
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, b.id, 'no ping-pong while the incumbent keeps refreshing voice');
  assert.ok(connDiag(gateway, b.id).lastVoiceAt > bLastVoiceBefore, 'incumbent lastVoiceAt was continuously refreshed by its own voice frames');
  const aDiag = connDiag(gateway, a.id);
  assert.equal(aDiag.selected, false);
  assert.ok(aDiag.challengeFrames >= 4, 'A accumulated a full confirmation window, but lacks the relative-energy advantage');
  assert.equal(aDiag.counters.forwardedToHost, 4, 'challenger A forwarded nothing after its initial burst');
  assert.ok(aDiag.counters.droppedByArbitration > 0, 'challenger A frames are dropped by arbitration');
});

test('H2 after the short energy gate: one loud spike still cannot steal from a paused incumbent; silence keeps flowing when no challenger is active', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aTone = tone(1024, 2000);
  const spike = tone(1024, 4000);
  const zero = silence(1024);
  for (let i = 0; i < 4; i += 1) sendA.audio(aTone);
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'A selected');
  // Let A's short energy gate expire without any challenger voice.
  await delay(260);
  // With no active challenger, A's real silence frames still flow so MOSS can
  // endpoint A's turn.
  const baseline = fake.state.sentAudio.length;
  sendA.audio(zero);
  await waitUntil(() => fake.state.sentAudio.length === baseline + 1, 2000, 'A silence forwarded with no active challenger');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(zero), true);
  // One loud B frame after the gate expired is still only a single spike.
  sendB.audio(spike);
  await waitUntil(() => connDiag(gateway, b.id).notSelectedFrames === 1, 2000, 'B spike buffered/dropped by arbitration');
  await delay(60);
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, a.id, 'single spike cannot steal after the energy gate expired');
  assert.equal(fake.state.sentAudio.length, baseline + 1, 'the single spike was not forwarded');
  assert.equal(fake.state.sentAudio.some((entry) => entry.bytes.equals(spike)), false);
});

/* -------------------------------------------------------------------------- */
/* A2. fix-voice-detect: stationary noise vs real speech + pause tolerance     */
/* -------------------------------------------------------------------------- */

/**
 * fix-voice-detect black-box regression (real gateway + real ws clients):
 * the PC (ticket, mic hardware OFF) streams its real captured residue at a
 * constant RMS ~32 while the phone streams real speech at RMS ~136 with
 * micro-pauses longer than the old 120 ms gap threshold. Before the fix the
 * PC's residue was classified voice (absolute floor 16), its noise floor
 * stayed at ~2 and the phone's challenge was reset on every pause, so the
 * phone lost ~83% of its frames to arbitration.
 */
test('fix-voice-detect: constant RMS~32 PC residue never wins the uplink; real phone speech with >120 ms micro-pauses is confirmed and every real frame reaches the Host with no >=400 ms hole', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const pc = await connectClient(port);
  const phone = await connectClient(port);
  const sendPc = makeSender(pc);
  const sendPhone = makeSender(phone);
  const TICK_MS = 30;
  const FRAME_BYTES = 1024; // 32 ms PCM16 @ 16 kHz
  const noise = tone(FRAME_BYTES, 32); // constant 32 RMS residue (PC mic OFF)
  // Phone speech: 4 voiced frames (160/90/160/110 RMS, mean ~130 like the
  // diagnostic speechRms 136.5) then 4 real low-level microphone frames
  // (RMS 8). L-a: each burst must carry >=120 ms of real audio AFTER the
  // >120 ms pause before it can confirm on its own (4 x 32 ms = 128 ms); the
  // old bug counted a 96 ms burst plus the previous burst across the pause.
  const speechCycle = [160, 90, 160, 110, 8, 8, 8, 8];
  const totalTicks = 40;
  const phoneFrames = [];
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick < totalTicks; tick += 1) {
      const phoneFrame = tone(FRAME_BYTES, speechCycle[tick % speechCycle.length]);
      phoneFrames.push(phoneFrame);
      const at = tick * TICK_MS;
      await sendAudioAt(gateway, sendPc, pc.id, noise, clock, at);
      await sendAudioAt(gateway, sendPhone, phone.id, phoneFrame, clock, at);
    }
    const diag = gateway.getUplinkDiagnostics();
    const pcDiag = connDiag(gateway, pc.id);
    const phoneDiag = connDiag(gateway, phone.id);
    assert.equal(diag.arbitration.selectedConnectionId, phone.id, 'the real phone speech source is selected');
    assert.equal(diag.arbitration.mode, 'arbitrated');
    assert.equal(diag.arbitration.switchCount, 1, 'the PC residue was never selected before the phone took over');
    assert.equal(phoneDiag.selected, true);
    assert.equal(pcDiag.selected, false);
    assert.equal(pcDiag.counters.forwardedToHost, 0, 'no PC residue frame ever reached the Host');
    assert.equal(pcDiag.voiceFrames, 0, 'constant RMS 32 residue is never voice');
    assert.equal(pcDiag.lastVoiceAt, null);
    assert.equal(pcDiag.classifiedAsNoiseFrames, pcDiag.counters.accepted);
    assert.equal(pcDiag.lastVoiceClass, 'noise');
    // fix-voice-detect-2: the floor is capped at 0.5 x VOICE_MIN_RMS = 18,
    // never at the residue's own level; the relative threshold stays below 36.
    assert.ok(pcDiag.noiseFloorRms > 12 && pcDiag.noiseFloorRms <= 18, `PC noise floor adapts conservatively, capped at 18 (got ${String(pcDiag.noiseFloorRms)})`);
    assert.equal(typeof pcDiag.noiseFloorUpdatedAt, 'number');
    assert.equal(pcDiag.voiceThresholdRms, 36, 'the effective threshold stays at the absolute 36 floor');
    assert.equal(pcDiag.rmsCoefficientOfVariation, 0, 'a constant-amplitude signal has zero frame RMS variation');
    assert.equal(pcDiag.steadySignal, true, 'the long constant residue is also exposed as a steady signal (diagnostics only)');
    assert.equal(typeof pcDiag.steadySignalSince, 'number');
    assert.equal(phoneDiag.counters.droppedByArbitration, 0, 'the phone loses zero frames to arbitration');
    assert.equal(phoneDiag.counters.forwardedToHost, phoneDiag.counters.accepted);
    assert.equal(fake.state.sentAudio.length, phoneDiag.counters.forwardedToHost);
    const phoneHex = new Set(phoneFrames.map((frame) => frame.toString('hex')));
    assert.equal(
      fake.state.sentAudio.every((entry) => phoneHex.has(entry.bytes.toString('hex'))),
      true,
      'Host receives only real phone microphone frames (never the PC residue)',
    );
    // Real pre-roll from the challenge's first voice frame, never synthesized.
    assert.equal(fake.state.sentAudio[0].bytes.equals(phoneFrames[0]), true, 'handover starts at the first real phone frame');
    assert.equal(
      fake.state.sentAudio.map((entry) => entry.bytes.toString('hex')).join('|'),
      phoneFrames.slice(0, fake.state.sentAudio.length).map((frame) => frame.toString('hex')).join('|'),
      'every phone frame arrives once, in order, from its first challenge frame onward',
    );
    let maxHostGap = 0;
    for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
      maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
    }
    assert.ok(maxHostGap < 400, `no MOSS-side frame gap >=400 ms during/after handover (observed max ${String(maxHostGap)} ms)`);
    assert.equal(phoneDiag.voiceFrames, 20, 'all 20 voiced phone frames were classified as voice (the 20 RMS 8 pause frames are noise)');
  });
});

test('fix-voice-detect-2: steady RMS 32 residue is tracked with a conservatively capped noiseFloorRms (<=18) and is counted as noise, not voice', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const sendA = makeSender(a);
  const totalTicks = 40;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick < totalTicks; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, tone(1024, 32), clock, tick * 30);
    }
    const entry = connDiag(gateway, a.id);
    // 40 below-absolute updates toward min(32, 18): 18 * (1 - 0.95^40) = 15.69, never above 18.
    assert.ok(entry.noiseFloorRms > 15 && entry.noiseFloorRms <= 18, `noiseFloorRms adapts toward the capped target 18 (got ${String(entry.noiseFloorRms)})`);
    assert.equal(typeof entry.noiseFloorUpdatedAt, 'number');
    assert.equal(entry.voiceFrames, 0, 'RMS 32 stays below the absolute 36 floor on every frame');
    assert.equal(entry.classifiedAsNoiseFrames, entry.counters.accepted);
    assert.equal(entry.lastVoiceClass, 'noise');
    assert.equal(entry.lastNoiseReason, 'belowAbsolute', 'RMS 32 stays below the absolute 36 floor even after steadySignal is set');
    assert.equal(entry.rmsStdDev, 0);
    assert.equal(entry.rmsCoefficientOfVariation, 0);
    assert.equal(entry.crestFactor, 1);
    assert.equal(entry.voiceThresholdRms, 36, 'the capped floor (<=18) can never lift the effective threshold above 36');
    assert.equal(entry.rmsHistoryFrames, totalTicks);
    assert.equal(entry.steadySignal, true, 'the >1 s constant residue is flagged as steadySignal (diagnostics)');
    // L-b: the window is 32 ms frames, so 32 x 32 ms = 1024 ms of REAL AUDIO
    // (not wall-clock span) is needed: frame index 31, at t = 31 * 30 ms.
    assert.equal(entry.steadySignalSince, 31 * 30, 'flag set at the first frame whose window audio sum reaches >= 1 s');
    assert.equal(entry.counters.forwardedToHost, totalTicks, 'the only unmuted connection still passes every frame, including steady noise');
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, a.id, 'the only unmuted connection still passes every frame');
  });
});

test('warm-up residue: a sustained steady mid-level tone (RMS 60, zero variance) is NEVER picked as the initial source (voiceFrames stays 0, no Host frame), even though steadySignal still sets only after >=1 s of WINDOW AUDIO; the floor stays <=18', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const totalTicks = 60;
  const steadyTone = tone(1024, 60);
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick < totalTicks; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, steadyTone, clock, tick * 30);
    }
    assert.ok(b.id > 0, 'second unmuted connection keeps the gateway in arbitration mode');
    const entry = connDiag(gateway, a.id);
    assert.equal(connDiag(gateway, b.id).counters.accepted, 0);
    // L-b: 32 ms frames paced every 30 ms. The duration-aware window needs
    // 32 x 32 ms = 1024 ms of real audio (frame index 31, t = 930 ms), NOT the
    // old wall-clock span of 1020 ms at frame index 34.
    assert.equal(entry.voiceFrames, 0, 'the dense constant RMS 60 stream is stationary noise from the first frames; the leading ambiguous frames are rolled back');
    assert.equal(entry.classifiedAsNoiseFrames, entry.counters.accepted);
    assert.equal(entry.steadySignal, true);
    assert.equal(entry.steadySignalSince, 31 * 30);
    assert.equal(entry.dynamicSpeechEver, false);
    assert.ok(entry.noiseFloorRms > 10 && entry.noiseFloorRms <= 18, `noiseFloorRms is capped at 18, far below the 60 RMS input (got ${String(entry.noiseFloorRms)})`);
    assert.equal(entry.voiceThresholdRms, 36, 'effective threshold stays at the absolute 36 floor');
    assert.equal(entry.lastVoiceClass, 'noise');
    assert.equal(entry.lastNoiseReason, 'steadySignal', 'noise reason explains the new steady-signal classification');
    assert.equal(entry.rmsStdDev, 0);
    assert.equal(entry.rmsCoefficientOfVariation, 0);
    assert.equal(entry.crestFactor, 1);
    assert.equal(entry.challengeFrames, 0, 'the warm-up challenge is cleared when the signal is flagged steady');
    assert.equal(entry.challengeConfirmed, false);
    // Regression: stationary warm-up residue must NOT become a new source (no
    // dynamic voice evidence, no initial selection), so none of its frames reach MOSS.
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null, 'steady warm-up noise is never the selected source');
    assert.equal(entry.selected, false);
    assert.equal(fake.state.sentAudio.length, 0, 'not one residue frame reaches the Host');
    assert.equal(entry.counters.forwardedToHost, 0);
    assert.equal(entry.counters.droppedByArbitration, totalTicks);
    assert.equal(entry.counters.accepted, entry.counters.forwardedToHost + entry.counters.droppedByMute + entry.counters.droppedByArbitration);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.switchCount, 0, 'never selected');
  });
});

test('fix-voice-detect: one high-energy spike still cannot preempt a real-speech incumbent, even after the 200 ms energy gate expired', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const speech = [420, 260, 500, 300, 450, 180].map((amplitude) => tone(1024, amplitude));
  for (let tick = 0; tick < 8; tick += 1) {
    sendA.audio(speech[tick % speech.length]);
    await delay(30);
  }
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected');
  await waitUntil(() => fake.state.sentAudio.length === 8, 2000, 'A speech forwarded');
  await delay(260); // the short 200 ms energy gate has expired
  const spike = tone(1024, 8000);
  sendB.audio(spike);
  await waitUntil(() => connDiag(gateway, b.id).notSelectedFrames === 1, 2000, 'B spike buffered/dropped');
  for (let tick = 0; tick < 4; tick += 1) {
    sendA.audio(speech[tick % speech.length]);
    await delay(30);
  }
  await waitUntil(() => fake.state.sentAudio.length === 12, 2000, 'A kept flowing after the spike');
  await delay(60);
  const diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.arbitration.selectedConnectionId, a.id, 'the single spike cannot steal the uplink');
  assert.equal(diag.arbitration.switchCount, 1);
  const bDiag = connDiag(gateway, b.id);
  assert.equal(bDiag.selected, false);
  assert.equal(bDiag.challengeFrames, 1);
  assert.equal(bDiag.challengeConfirmed, false, 'one spike is never a confirmed challenge');
  assert.equal(bDiag.counters.forwardedToHost, 0);
  assert.equal(fake.state.sentAudio.some((entry) => entry.bytes.equals(spike)), false, 'the spike was never forwarded');
  assert.equal(fake.state.sentAudio[8].bytes.equals(speech[0]), true, 'A\'s next real voice frame is forwarded');
  assert.equal(fake.state.sentAudio[11].bytes.equals(speech[3]), true);
});

test('fix-voice-detect: quiet multi-connection speech (RMS ~40 mean with clear variance) is still classified voice and wins; a unique connection still passes every frame', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  // Mean RMS over the cycle is exactly 40, with obvious frame-to-frame
  // dynamics (quiet speech), not a flat line.
  const quietCycle = [55, 25, 60, 20, 50, 30];
  const totalTicks = 12;
  for (let tick = 0; tick < totalTicks; tick += 1) {
    sendA.audio(silence(1024));
    sendB.audio(tone(1024, quietCycle[tick % quietCycle.length]));
    await delay(30);
  }
  await waitUntil(() => connDiag(gateway, b.id).counters.accepted === totalTicks, 2500, 'quiet B frames processed');
  await delay(80);
  const diag = gateway.getUplinkDiagnostics();
  const bDiag = connDiag(gateway, b.id);
  assert.equal(diag.arbitration.selectedConnectionId, b.id, 'quiet dynamic speech still challenges successfully');
  assert.equal(diag.arbitration.switchCount, 1);
  assert.equal(bDiag.voiceFrames, 6, 'the six louder frames of the cycle are voice');
  assert.ok(bDiag.speechRms > 45 && bDiag.speechRms < 65, `quiet speech RMS is exposed (got ${String(bDiag.speechRms)})`);
  assert.equal(bDiag.counters.droppedByArbitration, 0);
  assert.equal(bDiag.counters.forwardedToHost, bDiag.counters.accepted);
  assert.equal(connDiag(gateway, a.id).counters.forwardedToHost, 0);
  // B becomes the only unmuted connection: H1 unconditional passthrough,
  // including digital silence and a constant RMS 40 quiet frame.
  a.close();
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.mode === 'single'
    && gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === b.id, 2000, 'B unique and selected');
  const before = fake.state.sentAudio.length;
  const quietUnique = tone(1024, 40);
  sendB.audio(silence(1024));
  sendB.audio(quietUnique);
  await waitUntil(() => fake.state.sentAudio.length === before + 2, 2000, 'unique B silence + quiet frame forwarded');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(quietUnique), true);
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
});

test('fix-voice-detect: simultaneous similar real speech on two mics picks one source and never ping-pongs', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const speech = [180, 100, 220, 90, 170, 120, 200, 80].map((amplitude) => tone(1024, amplitude));
  const totalTicks = 24;
  for (let tick = 0; tick < totalTicks; tick += 1) {
    const frame = speech[tick % speech.length];
    sendA.audio(frame);
    sendB.audio(frame);
    await delay(30);
  }
  await waitUntil(
    () => connDiag(gateway, a.id).counters.accepted === totalTicks
      && connDiag(gateway, b.id).counters.accepted === totalTicks,
    2500,
    'both streams processed',
  );
  await delay(80);
  const diag = gateway.getUplinkDiagnostics();
  const winnerId = diag.arbitration.selectedConnectionId;
  assert.ok(winnerId === a.id || winnerId === b.id, 'one of the two microphones is selected');
  assert.equal(diag.arbitration.switchCount, 1, 'one initial selection, zero ping-pong while both keep talking');
  const loserId = winnerId === a.id ? b.id : a.id;
  const winner = connDiag(gateway, winnerId);
  const loser = connDiag(gateway, loserId);
  assert.equal(winner.selected, true);
  assert.equal(loser.selected, false);
  assert.equal(winner.counters.droppedByArbitration, 0);
  assert.equal(winner.counters.forwardedToHost, winner.counters.accepted);
  assert.equal(loser.counters.forwardedToHost, 0, 'the non-selected mic never leaks into the uplink');
  assert.ok(loser.counters.droppedByArbitration > 0);
  assert.equal(fake.state.sentAudio.length, winner.counters.forwardedToHost);
});

/* -------------------------------------------------------------------------- */
/* A3. fix-voice-detect-2: steadySignal, slow confirmation, isolated spikes  */
/* -------------------------------------------------------------------------- */

/** Deterministic quiet-speech RMS cycle: mean 65, CV ~0.17 (review High-1 parameters). */
const QUIET_SPEECH_CV = [50, 80, 53, 77, 56, 74, 59, 71];

test('warm-up stationary suppression: a 0.6 s steady quiet vowel (RMS 68-72, CV~0.016) is noise and is not selected, but it does NOT lock later dynamic quiet speech (RMS 50-80, CV~0.17): that speech is voice, confirms B and is forwarded from its first frame', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendB = makeSender(b);
  // The reviewer's H1 probe: 30 x 20 ms steady quiet "vowel" frames first
  // (span 580 ms < the 1 s steadySignal window), then 80 frames (1.6 s) of
  // normally fluctuating quiet speech.
  const steadyVowel = Array.from({ length: 30 }, (_, i) => tone(640, 70 + [1, 0, -1, 2][i % 4]));
  const quietSpeech = Array.from({ length: 80 }, (_, i) => tone(640, QUIET_SPEECH_CV[i % QUIET_SPEECH_CV.length]));
  assert.ok(Math.abs(pcmRms(steadyVowel[0]) - 71) < 0.01);
  await withScriptedClock(async (clock) => {
    let at = 0;
    for (const frame of steadyVowel) {
      await sendAudioAt(gateway, sendB, b.id, frame, clock, at);
      at += 20;
    }
    const afterVowel = connDiag(gateway, b.id);
    assert.equal(afterVowel.voiceFrames, 0, 'the dense flat 70 RMS vowel is stationary warm-up noise, not voice');
    assert.equal(afterVowel.classifiedAsNoiseFrames, 30);
    assert.equal(afterVowel.selected, false);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null, 'the flat vowel never wins the initial source');
    assert.equal(afterVowel.counters.forwardedToHost, 0);
    assert.equal(afterVowel.counters.droppedByArbitration, 30);
    for (const frame of quietSpeech) {
      await sendAudioAt(gateway, sendB, b.id, frame, clock, at);
      at += 20;
    }
    const diag = gateway.getUplinkDiagnostics();
    const bDiag = connDiag(gateway, b.id);
    assert.equal(bDiag.voiceFrames, 80, 'all 80 dynamic quiet frames are voice; the flat vowel stays noise');
    assert.equal(bDiag.classifiedAsNoiseFrames, 30);
    assert.equal(bDiag.steadySignal, false, 'the steady flag requires a whole >=1 s window');
    assert.equal(bDiag.steadySignalSince, null);
    assert.equal(bDiag.lastVoiceClass, 'voice');
    assert.equal(bDiag.lastNoiseReason, 'none', 'no frame after the steady segment is belowFloor / steadySignal');
    assert.ok(bDiag.noiseFloorRms <= 18, `the noise floor never rises to the quiet speech level (got ${String(bDiag.noiseFloorRms)})`);
    assert.equal(bDiag.voiceThresholdRms, 36, 'the effective threshold stays at the absolute 36 floor');
    assert.equal(diag.arbitration.mode, 'arbitrated');
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'quiet B is selected');
    assert.equal(diag.arbitration.switchCount, 1);
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.counters.accepted, 110);
    assert.equal(bDiag.counters.forwardedToHost, 84, 'all 80 dynamic quiet frames + at most 80 ms real lead-in reach the Host');
    assert.equal(bDiag.counters.droppedByArbitration, 26, 'only the flat-vowel frames dropped before the handover stay dropped');
    assert.equal(bDiag.counters.droppedByMute, 0);
    assert.equal(fake.state.sentAudio.length, 84);
    assert.equal(
      fake.state.sentAudio.slice(4).every((entry, index) => entry.bytes.equals(quietSpeech[index])),
      true,
      'every dynamic quiet frame (from its first) is forwarded in order after the real 80 ms lead-in',
    );
    assert.equal(fake.state.sentAudio.at(-1).bytes.equals(quietSpeech.at(-1)), true, 'the last fluctuating quiet frame is forwarded unchanged');
  });
});

test('warm-up regression + recovery: a >1 s flat quiet residue (RMS 40) is flagged steadySignal and is never a source; later dynamic quiet speech (RMS 50-80) clears the flag, becomes the source and is forwarded from its first frame', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendB = makeSender(b);
  const steadyResidue = Array.from({ length: 60 }, () => tone(640, 40));
  const quietSpeech = Array.from({ length: 80 }, (_, i) => tone(640, QUIET_SPEECH_CV[i % QUIET_SPEECH_CV.length]));
  await withScriptedClock(async (clock) => {
    let at = 0;
    for (const frame of steadyResidue) {
      await sendAudioAt(gateway, sendB, b.id, frame, clock, at);
      at += 20;
    }
    const steadyDiag = connDiag(gateway, b.id);
    assert.equal(steadyDiag.steadySignal, true, 'a 1.2 s flat RMS 40 stream is steadySignal');
    // 20 ms frames at 20 ms pacing: 50 x 20 ms = 1000 ms of window audio is
    // reached at frame index 49 (t = 980 ms).
    assert.equal(steadyDiag.steadySignalSince, 49 * 20);
    assert.equal(steadyDiag.voiceFrames, 0, 'the flat residue is stationary noise from its first frames');
    assert.equal(steadyDiag.classifiedAsNoiseFrames, 60);
    assert.equal(steadyDiag.dynamicSpeechEver, false);
    assert.equal(steadyDiag.lastNoiseReason, 'steadySignal');
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null, 'the flat residue is NOT selected as a source');
    assert.equal(steadyDiag.selected, false);
    assert.equal(steadyDiag.counters.forwardedToHost, 0, 'no residue frame reaches the Host');
    assert.equal(steadyDiag.counters.droppedByArbitration, 60);
    assert.equal(fake.state.sentAudio.length, 0);
    assert.ok(steadyDiag.noiseFloorRms <= 18, `the floor stays capped at 18 (got ${String(steadyDiag.noiseFloorRms)})`);
    for (const frame of quietSpeech) {
      await sendAudioAt(gateway, sendB, b.id, frame, clock, at);
      at += 20;
    }
    const diag = gateway.getUplinkDiagnostics();
    const bDiag = connDiag(gateway, b.id);
    assert.equal(bDiag.steadySignal, false, 'CV >= 0.10 clears steadySignal (recoverable flag)');
    assert.equal(bDiag.steadySignalSince, null);
    assert.equal(bDiag.lastVoiceClass, 'voice');
    assert.equal(bDiag.lastNoiseReason, 'none');
    assert.ok(bDiag.voiceFrames >= 75 && bDiag.voiceFrames <= 80, `the dynamic quiet frames are voice (got ${String(bDiag.voiceFrames)})`);
    assert.equal(bDiag.voiceFrames + bDiag.classifiedAsNoiseFrames, 140);
    assert.equal(bDiag.dynamicSpeechEver, true);
    assert.ok(bDiag.noiseFloorRms <= 18, `the floor never rises to the speech level (got ${String(bDiag.noiseFloorRms)})`);
    assert.equal(bDiag.voiceThresholdRms, 36);
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'the quiet fluctuating speech is selected after clearing the flag');
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.counters.accepted, 140);
    assert.ok(bDiag.counters.forwardedToHost >= 80 && bDiag.counters.forwardedToHost <= 84, `all dynamic quiet frames (+ at most 80 ms real lead-in) are forwarded (got ${String(bDiag.counters.forwardedToHost)})`);
    assert.equal(bDiag.counters.droppedByArbitration, bDiag.counters.accepted - bDiag.counters.forwardedToHost);
    assert.equal(bDiag.counters.accepted, bDiag.counters.forwardedToHost + bDiag.counters.droppedByMute + bDiag.counters.droppedByArbitration);
    assert.equal(fake.state.sentAudio.length, bDiag.counters.forwardedToHost);
    const residueHex = steadyResidue[0].toString('hex');
    const residueForwarded = fake.state.sentAudio.filter((entry) => entry.bytes.toString('hex') === residueHex).length;
    assert.ok(residueForwarded <= 4, `at most the real 80 ms lead-in before the first dynamic frame is residue (got ${String(residueForwarded)} frames)`);
    // Every frame of the selected stream arrives once, in order, unchanged;
    // the fluctuating quiet speech is forwarded from its very first frame.
    const recovered = quietSpeech;
    const tail = fake.state.sentAudio.slice(-recovered.length);
    assert.equal(
      tail.map((entry) => entry.bytes.toString('hex')).join('|'),
      recovered.map((frame) => frame.toString('hex')).join('|'),
      'all quiet speech frames after the steady residue are forwarded in order',
    );
  });
});

test('fix-voice-detect-2 H2: slow challenger (20 ms voice frames every 100 ms, 12 frames) confirms at the 6th frame and takes over; the incumbent keeps flowing until confirmation', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const bFrame = tone(640, 1200); // 20 ms voice frame, constant 1200 RMS (high-confidence loud)
  // A keeps speaking real (varying, quieter) speech throughout B's attempt;
  // B's 1200 RMS is louder than A's ~600 speechRms, so once confirmed it has
  // the 1.15x relative-energy advantage and may take over while A keeps talking.
  const aSpeech = [800, 500, 700, 450, 750, 550, 650, 500].map((amplitude) => tone(1024, amplitude));
  assert.ok(Math.abs(pcmRms(bFrame) - 1200) < 0.01);
  await withScriptedClock(async (clock) => {
    let bSent = 0;
    let bAfterFifth = null;
    for (let t = 0; t <= 1500; t += 20) {
      if (t <= 1000) await sendAudioAt(gateway, sendA, a.id, aSpeech[(t / 20) % aSpeech.length], clock, t);
      if (t >= 400 && (t - 400) % 100 === 0 && bSent < 12) {
        await sendAudioAt(gateway, sendB, b.id, bFrame, clock, t);
        bSent += 1;
        if (bSent === 5) bAfterFifth = connDiag(gateway, b.id);
      }
    }
    assert.equal(bSent, 12);
    assert.ok(bAfterFifth !== null);
    assert.equal(bAfterFifth.voiceFrames, 5, 'all 5 slow frames were classified voice');
    assert.equal(bAfterFifth.challengeFrames, 5);
    assert.equal(bAfterFifth.challengeConfirmed, false, '5 x 20 ms = 100 ms audio is still below the 120 ms threshold');
    assert.equal(bAfterFifth.selected, false);
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'the slow but sustained challenger confirms and takes over');
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.voiceFrames, 12, 'all 12 slow voice frames are classified voice');
    assert.equal(bDiag.counters.accepted, 12);
    assert.equal(bDiag.counters.forwardedToHost, 12, 'all 12 real B frames reach the Host (6 via pre-roll, 6 live)');
    assert.equal(bDiag.counters.droppedByArbitration, 0);
    assert.equal(diag.arbitration.switchCount, 2, 'A initial selection, B confirmed takeover');
    // A keeps flowing while B is merely confirming (t=0..900 inclusive),
    // including the frame at the same timestamp processed before B's 6th frame.
    assert.equal(aDiag.counters.forwardedToHost, 46, 'every A frame up to B confirmation was forwarded');
    const firstB = fake.state.sentAudio.findIndex((entry) => entry.bytes.equals(bFrame));
    assert.ok(firstB > 0, 'B frames were handed over');
    assert.equal(firstB, 46, 'A forwarded 46 frames before the first B handover frame');
    assert.equal(
      fake.state.sentAudio.slice(firstB).every((entry) => entry.bytes.equals(bFrame)),
      true,
      'after B confirmation no further A frame is forwarded',
    );
    assert.equal(fake.state.sentAudio.length, 46 + 12);
  });
});

test('warm-up regression M1: a sustained constant sine (RMS 100) becomes steadySignal after >=1 s of window audio and is NEVER selected/forwarded while the only other connection is idle; the later dynamic quiet speech is the first (and only) source', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const loudSine = sineWave(640, 100); // 20 ms, 500 Hz sine at RMS 100 (review M1 probe)
  assert.ok(Math.abs(pcmRms(loudSine) - 100) < 0.5, `probe sine RMS is ~100 (got ${String(pcmRms(loudSine))})`);
  const bQuiet = Array.from({ length: 41 }, (_, i) => tone(640, QUIET_SPEECH_CV[i % QUIET_SPEECH_CV.length]));
  await withScriptedClock(async (clock) => {
    let bSent = 0;
    let beforeBDiag = null;
    let selectedBeforeB = 'not-captured';
    for (let t = 0; t <= 2400; t += 20) {
      await sendAudioAt(gateway, sendA, a.id, loudSine, clock, t);
      if (t === 1500) {
        beforeBDiag = connDiag(gateway, a.id);
        selectedBeforeB = gateway.getUplinkDiagnostics().arbitration.selectedConnectionId;
      }
      if (t >= 1600) {
        await sendAudioAt(gateway, sendB, b.id, bQuiet[bSent], clock, t);
        bSent += 1;
      }
    }
    assert.equal(bSent, 41);
    assert.ok(beforeBDiag !== null);
    // With B idle: the dense constant sine is stationary warm-up noise from the
    // start (it never wins a source election) and steadySignal still sets at
    // exactly the >=1 s audio-duration mark.
    assert.equal(selectedBeforeB, null, 'steady loud noise is never selected while B is idle');
    assert.equal(beforeBDiag.selected, false);
    assert.equal(beforeBDiag.voiceFrames, 0, 'none of the constant tone frames is voice');
    assert.equal(beforeBDiag.classifiedAsNoiseFrames, 76);
    assert.equal(beforeBDiag.dynamicSpeechEver, false);
    assert.equal(beforeBDiag.lastVoiceClass, 'noise');
    assert.equal(beforeBDiag.lastNoiseReason, 'steadySignal', 'the RMS >= 96 constant tone is now classified as steadySignal noise');
    assert.equal(beforeBDiag.steadySignal, true);
    assert.equal(beforeBDiag.steadySignalSince, 49 * 20, '20 ms frames reach a 1000 ms window audio sum at frame index 49');
    assert.ok(beforeBDiag.noiseFloorRms > 12 && beforeBDiag.noiseFloorRms <= 18, `the floor is capped at 18, never at the tone's RMS (got ${String(beforeBDiag.noiseFloorRms)})`);
    assert.equal(beforeBDiag.voiceThresholdRms, 36);
    // t = 0..1500 ms is 76 frames: none of them reached the Host.
    assert.equal(beforeBDiag.counters.forwardedToHost, 0, 'not one constant-tone frame reaches the Host');
    assert.equal(beforeBDiag.counters.droppedByArbitration, 76);
    // With B sending real dynamic quiet speech, B confirms and becomes the
    // first selected source; A never forwards anything.
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'real quiet speech B is selected over steady loud noise A');
    assert.equal(diag.arbitration.switchCount, 1, 'B is the only selection; A was never selected');
    assert.equal(diag.arbitration.selectedConnectionId === a.id, false);
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.voiceFrames, 41, 'all real quiet speech frames are voice');
    assert.equal(bDiag.counters.accepted, 41);
    assert.equal(bDiag.counters.forwardedToHost, 41);
    assert.equal(bDiag.counters.droppedByArbitration, 0);
    assert.equal(aDiag.selected, false);
    assert.equal(aDiag.steadySignal, true);
    assert.equal(aDiag.lastVoiceClass, 'noise');
    assert.equal(aDiag.lastNoiseReason, 'steadySignal');
    assert.equal(aDiag.voiceFrames, 0, 'A never gains voice frames');
    assert.equal(aDiag.counters.accepted, 121);
    assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
    assert.equal(aDiag.counters.forwardedToHost, 0);
    assert.equal(aDiag.counters.droppedByArbitration, 121);
    assert.equal(aDiag.noiseFloorRms <= 18, true);
    assert.equal(aDiag.voiceThresholdRms, 36);
    assert.equal(fake.state.sentAudio.length, 41);
    assert.equal(fake.state.sentAudio[0].bytes.equals(bQuiet[0]), true, 'B handover starts at its first real frame');
    assert.equal(fake.state.sentAudio.at(-1).bytes.equals(bQuiet[40]), true);
    const bHex = new Set(bQuiet.map((frame) => frame.toString('hex')));
    assert.equal(fake.state.sentAudio.every((entry) => bHex.has(entry.bytes.toString('hex'))), true, 'only real dynamic B frames reach the Host; none of A\'s steady loud noise does');
    // No Host-side hole >=400 ms anywhere (the confirmation window is covered
    // by B's real pre-roll from its first voice frame).
    let maxHostGap = 0;
    for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
      maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
    }
    assert.ok(maxHostGap < 400, `no Host-side hole >=400 ms (observed max ${String(maxHostGap)} ms)`);
  });
});

test('fix-voice-detect-2 M2: a 2-frame burst plus isolated loud frames (multiple >120 ms gaps) with >=4 voice frames / 128 ms audio cannot confirm or steal; the incumbent keeps flowing', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  // A keeps speaking real (varying) speech throughout.
  const aPattern = [300, 180, 260, 150, 280, 200, 240, 160].map((amplitude) => tone(1024, amplitude));
  const bVoices = new Map([[0, 400], [34, 400], [166, 400], [310, 400]]);
  const bLowTimes = [66, 98, 130, 198, 230, 262, 294, 342, 374, 400];
  const events = [];
  for (let t = 0, i = 0; t <= 600; t += 20, i += 1) {
    events.push({ t, who: 'a', frame: aPattern[i % aPattern.length] });
  }
  for (const [t, amplitude] of bVoices) events.push({ t, who: 'b', frame: tone(1024, amplitude) });
  for (const t of bLowTimes) events.push({ t, who: 'b', frame: tone(1024, 8) });
  events.sort((x, y) => (x.t - y.t) || (x.who === y.who ? 0 : x.who === 'a' ? -1 : 1));
  await withScriptedClock(async (clock) => {
    for (const event of events) {
      if (event.who === 'a') await sendAudioAt(gateway, sendA, a.id, event.frame, clock, event.t);
      else await sendAudioAt(gateway, sendB, b.id, event.frame, clock, event.t);
    }
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    // B individually produced 4 voice frames x 32 ms = 128 ms of audio, enough
    // for the old 400 ms sliding window. Gaps between them are 34, 132, 144 ms:
    // two long gaps + an isolated tail => rejected.
    assert.equal(bDiag.voiceFrames, 4, 'the four loud frames are individually voice');
    assert.equal(bDiag.challengeFrames, 1, 'a second >120 ms gap collapses the evidence to the new segment');
    assert.equal(bDiag.challengeConfirmed, false, 'isolated loud frames never form a confirmed phrase');
    assert.equal(bDiag.selected, false);
    assert.equal(bDiag.counters.forwardedToHost, 0, 'none of B frames reaches the Host');
    assert.equal(diag.arbitration.selectedConnectionId, a.id, 'A remains the selected source');
    assert.equal(diag.arbitration.switchCount, 1, 'B never stole the uplink');
    assert.equal(aDiag.selected, true);
    assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost, 'every A frame keeps flowing');
    const aHex = new Set(aPattern.map((frame) => frame.toString('hex')));
    assert.equal(fake.state.sentAudio.length, aDiag.counters.accepted);
    assert.equal(fake.state.sentAudio.every((entry) => aHex.has(entry.bytes.toString('hex'))), true, 'Host receives only A real speech frames');
  });
});

test('fix-voice-detect-2 L1: a sparse-then-dense phrase keeps real audio from its FIRST voice frame; the sliding evidence window never advances the challenge onset', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aFrame = tone(1024, 2500);
  // B streams one 20 ms frame every 20 ms: voice at 0, 5, 10, 15, 20 then
  // dense 20..39 (a "sparse then dense" single phrase). Voice amplitude 1200
  // is high-confidence loud; the low frames are digital low-level RMS 8.
  const bFrames = Array.from({ length: 40 }, (_, i) => (
    i === 0 || i === 5 || i === 10 || i === 15 || i >= 20 ? tone(640, 1200) : tone(640, 8)
  ));
  const events = [];
  for (let i = 0; i < 4; i += 1) events.push({ t: i * 20, who: 'a', frame: aFrame });
  for (let i = 0; i < bFrames.length; i += 1) events.push({ t: 200 + i * 20, who: 'b', frame: bFrames[i] });
  events.sort((x, y) => x.t - y.t);
  await withScriptedClock(async (clock) => {
    for (const event of events) {
      if (event.who === 'a') await sendAudioAt(gateway, sendA, a.id, event.frame, clock, event.t);
      else await sendAudioAt(gateway, sendB, b.id, event.frame, clock, event.t);
    }
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'B confirms and takes over');
    assert.equal(diag.arbitration.switchCount, 2);
    assert.equal(bDiag.voiceFrames, 24, 'voice frames at indices 0,5,10,15 and 20..39');
    assert.equal(bDiag.counters.accepted, 40);
    assert.equal(bDiag.counters.forwardedToHost, 40, 'all real audio from the phrase onset (including the sparse first voice frame) is handed over');
    assert.equal(bDiag.counters.droppedByArbitration, 0);
    assert.equal(aDiag.counters.forwardedToHost, 4);
    const afterA = fake.state.sentAudio.slice(4);
    assert.equal(afterA.length, 40);
    assert.equal(afterA[0].bytes.equals(bFrames[0]), true, 'the FIRST voice frame at the challenge onset is delivered (old sliding-startAt dropped it)');
    for (let i = 0; i < bFrames.length; i += 1) {
      assert.equal(afterA[i].bytes.equals(bFrames[i]), true, `B frame ${i} arrives unchanged and in order`);
    }
  });
});

test('fix-voice-detect-2 L2/L3: clearing voice state resets the dynamics window/floor/last classification; stale challenge evidence is recomputed in diagnostics even with no new voice frame', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const steadyTone = tone(1024, 60);
  const quietFrames = Array.from({ length: 12 }, (_, i) => tone(640, QUIET_SPEECH_CV[i % QUIET_SPEECH_CV.length]));
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick < 40; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, steadyTone, clock, tick * 30);
    }
    const beforeMute = connDiag(gateway, a.id);
    assert.equal(beforeMute.steadySignal, true);
    assert.equal(beforeMute.selected, false, 'steady warm-up noise is never a selected source');
    assert.equal(beforeMute.voiceFrames, 0);
    assert.equal(beforeMute.counters.forwardedToHost, 0, 'no steady frame before the mute reached the Host');
    assert.equal(beforeMute.counters.droppedByArbitration, 40);
    assert.equal(beforeMute.rmsHistoryFrames, 40);
    assert.ok(beforeMute.noiseFloorRms > 4 && beforeMute.noiseFloorRms <= 18);
    assert.equal(beforeMute.lastVoiceClass, 'noise');

    // L2: mute clears the dynamic window, floor and last-frame classification.
    clock.set(1500);
    a.send({ type: 'mute', muted: true });
    await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true, 3000, 'A muted ack');
    const muted = connDiag(gateway, a.id);
    assert.equal(muted.muted, true);
    assert.equal(muted.rmsHistoryFrames, 0, 'mute clears the dynamics window');
    assert.equal(muted.steadySignal, false, 'mute clears the recoverable steady flag');
    assert.equal(muted.steadySignalSince, null);
    assert.equal(muted.noiseFloorRms, 0, 'mute clears the adapted floor');
    assert.equal(muted.noiseFloorUpdatedAt, null);
    assert.equal(muted.lastRms, null);
    assert.equal(muted.rmsStdDev, 0);
    assert.equal(muted.rmsCoefficientOfVariation, 0);
    assert.equal(muted.crestFactor, 0);
    assert.equal(muted.voiceThresholdRms, null);
    assert.equal(muted.lastVoiceClass, 'none', 'L3: lastVoiceClass no longer shows the pre-mute classification');
    assert.equal(muted.lastNoiseReason, 'none');
    assert.equal(muted.voiceFrames, 0, 'cumulative call counters are kept (the residue was never voice)');

    // Unmute: the first new frame starts from a clean window and is voice.
    clock.set(1600);
    a.send({ type: 'mute', muted: false });
    await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === false, 3000, 'A unmuted ack');
    await sendAudioAt(gateway, sendA, a.id, quietFrames[0], clock, 1700);
    const firstAfterUnmute = connDiag(gateway, a.id);
    assert.equal(firstAfterUnmute.lastVoiceClass, 'voice', 'the first post-unmute frame is judged on fresh history, not pre-mute steady history');
    assert.equal(firstAfterUnmute.lastNoiseReason, 'none');
    assert.equal(firstAfterUnmute.rmsHistoryFrames, 1);
    assert.equal(firstAfterUnmute.steadySignal, false);
    assert.equal(firstAfterUnmute.noiseFloorRms, 0);
    assert.equal(firstAfterUnmute.voiceThresholdRms, 36);
    assert.equal(firstAfterUnmute.voiceFrames, 1);
    for (let i = 1; i < quietFrames.length; i += 1) {
      await sendAudioAt(gateway, sendA, a.id, quietFrames[i], clock, 1700 + i * 20);
    }
    const afterQuiet = connDiag(gateway, a.id);
    assert.equal(afterQuiet.steadySignal, false);
    assert.equal(afterQuiet.selected, true, 'the post-unmute fluctuating quiet speech confirms and is selected');
    assert.equal(afterQuiet.counters.accepted, 52);
    assert.equal(afterQuiet.counters.forwardedToHost, 12, 'only the 12 real quiet frames after unmute reach the Host');
    assert.equal(afterQuiet.counters.droppedByArbitration, 40, 'the pre-mute steady residue stays dropped');
    assert.equal(afterQuiet.counters.accepted, afterQuiet.counters.forwardedToHost + afterQuiet.counters.droppedByMute + afterQuiet.counters.droppedByArbitration);
    assert.equal(fake.state.sentAudio.length, 12);
    assert.equal(
      fake.state.sentAudio.map((entry) => entry.bytes.toString('hex')).join('|'),
      quietFrames.map((frame) => frame.toString('hex')).join('|'),
      'all 12 post-unmute quiet frames are forwarded in order',
    );

    // L3: B builds a partial (3-frame, 60 ms) challenge while A is selected,
    // then stops. Once 800 ms pass with no new B frame the diagnostics must
    // show 0 challenge frames / not confirmed without waiting for another frame.
    const bPartialTone = tone(640, 1200);
    for (let i = 0; i < 3; i += 1) await sendAudioAt(gateway, sendB, b.id, bPartialTone, clock, 1940 + i * 20);
    const bPartial = connDiag(gateway, b.id);
    assert.equal(bPartial.voiceFrames, 3);
    assert.equal(bPartial.challengeFrames, 3);
    assert.equal(bPartial.challengeConfirmed, false);
    clock.set(2800);
    const bExpired = connDiag(gateway, b.id);
    assert.equal(bExpired.challengeFrames, 0, 'stale evidence is recomputed out of the diagnostics window');
    assert.equal(bExpired.challengeConfirmed, false);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, a.id, 'A stays selected throughout');
  });
});

/* -------------------------------------------------------------------------- */
/* A4. steady-release fix: no stream hole, steady cannot block, L-a, L-b       */
/* -------------------------------------------------------------------------- */

test('steady-release fix (no stream break): a selected incumbent that turns into constant RMS60 keeps forwarding every frame (never selected=null, no >=400 ms Host hole); later fluctuating quiet speech still clears the flag and is forwarded', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const frames = [];
  const start = 10_000;
  let steadyTicksObserved = 0;
  let selectedNotAWhileSteady = 0;
  let atSteadyEnd = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= 132; tick += 1) {
      let frame;
      if (tick <= 30) frame = tone(640, QUIET_SPEECH_CV[tick % QUIET_SPEECH_CV.length]);
      else if (tick <= 105) frame = tone(640, 60);
      else frame = tone(640, QUIET_SPEECH_CV[tick % QUIET_SPEECH_CV.length]);
      frames.push(frame);
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + tick * 20);
      const entry = connDiag(gateway, a.id);
      if (entry.steadySignal === true) {
        steadyTicksObserved += 1;
        if (gateway.getUplinkDiagnostics().arbitration.selectedConnectionId !== a.id) selectedNotAWhileSteady += 1;
      }
      if (tick === 105) {
        atSteadyEnd = {
          steady: entry.steadySignal,
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          forwarded: entry.counters.forwardedToHost,
          dropped: entry.counters.droppedByArbitration,
          hostFrames: fake.state.sentAudio.length,
        };
      }
    }
    assert.ok(b.id > 0);
    assert.ok(steadyTicksObserved > 0, 'A did reach steadySignal during the constant RMS60 segment');
    assert.equal(selectedNotAWhileSteady, 0, 'the selected steady incumbent is never released (selected=null) nor replaced by idle B');
    assert.ok(atSteadyEnd !== null);
    assert.equal(atSteadyEnd.steady, true, 'A is steadySignal at the end of the constant segment');
    assert.equal(atSteadyEnd.selected, a.id, 'A is still the selected source while steady');
    assert.equal(atSteadyEnd.forwarded, 106, 'every one of the 106 frames sent so far (speech + steady noise) was forwarded');
    assert.equal(atSteadyEnd.dropped, 0);
    assert.equal(atSteadyEnd.hostFrames, 106, 'Host received a frame for every tick; no hole while A became steady');

    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    assert.equal(diag.arbitration.selectedConnectionId, a.id, 'A is still selected after the fluctuating speech resumes');
    assert.equal(diag.arbitration.switchCount, 1, 'A was selected once during warm-up and never released/re-selected');
    assert.equal(aDiag.selected, true);
    assert.equal(aDiag.steadySignal, false, 'CV >= 0.10 clears steadySignal when fluctuating quiet speech returns');
    assert.equal(aDiag.steadySignalSince, null);
    assert.equal(aDiag.counters.accepted, 133);
    assert.equal(aDiag.counters.forwardedToHost, 133, 'every frame of the whole run is forwarded exactly once');
    assert.equal(aDiag.counters.droppedByArbitration, 0);
    assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
    assert.equal(fake.state.sentAudio.length, 133);
    assert.equal(
      fake.state.sentAudio.map((entry) => entry.bytes.toString('hex')).join('|'),
      frames.map((frame) => frame.toString('hex')).join('|'),
      'the Host receives the real frames in order across speech -> steady -> speech, with no synthesized frames',
    );
    let maxHostGap = 0;
    for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
      maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
    }
    assert.equal(maxHostGap, 20, `no Host-side hole >= 400 ms across the steady segment (observed max ${String(maxHostGap)} ms)`);
  });
});

test('steady-release fix: a steady incumbent does not hold the 1.15x energy gate or its 200 ms window; a quiet confirmed challenger takes over on the exact frame it confirms with its real pre-roll', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const loudSine = sineWave(640, 100); // 20 ms 500 Hz sine at RMS 100 (steady noise)
  assert.ok(Math.abs(pcmRms(loudSine) - 100) < 0.5);
  // A must first win the source with REAL dynamic speech; a flat warm-up
  // residue stream is never selected anymore. It then turns into the steady
  // loud sine (a legitimate selected incumbent that becomes steadySignal).
  const aSpeech = [800, 1200, 850, 1150, 900, 1100, 950, 1050].map((amplitude) => tone(640, amplitude));
  const bFrames = QUIET_SPEECH_CV.map((amplitude) => tone(640, amplitude));
  const start = 20_000;
  let beforeB = null;
  let afterFifthB = null;
  let afterSixthB = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= 100; tick += 1) {
      const at = start + tick * 20;
      await sendAudioAt(gateway, sendA, a.id, tick < aSpeech.length ? aSpeech[tick] : loudSine, clock, at);
      if (tick === 60) {
        // t = 1200 ms, after A's frame and before B's first frame: A was
        // selected by its dynamic speech and is steadySignal since tick 59.
        const aDiag = connDiag(gateway, a.id);
        beforeB = {
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          aSteady: aDiag.steadySignal,
          aForwarded: aDiag.counters.forwardedToHost,
          aLastVoiceAt: aDiag.lastVoiceAt,
          aSpeechRms: aDiag.speechRms,
          aVoiceFrames: aDiag.voiceFrames,
          hostFrames: fake.state.sentAudio.length,
        };
      }
      if (tick >= 60) {
        const index = tick - 60;
        await sendAudioAt(gateway, sendB, b.id, bFrames[index % bFrames.length], clock, at);
        const n = index + 1;
        if (n === 5) {
          afterFifthB = {
            selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
            bConfirmed: connDiag(gateway, b.id).challengeConfirmed,
            bForwarded: connDiag(gateway, b.id).counters.forwardedToHost,
            bChallengeFrames: connDiag(gateway, b.id).challengeFrames,
            now: at,
          };
        }
        if (n === 6) {
          afterSixthB = {
            selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
            now: at,
            aLastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
          };
        }
      }
    }
    assert.ok(beforeB !== null);
    assert.equal(beforeB.aSteady, true, 'A (selected by dynamic speech, now constant RMS 100) is steadySignal before B starts');
    assert.equal(beforeB.selected, a.id, 'the legitimately selected steady A is still the source while B is idle');
    assert.equal(beforeB.aForwarded, 61, 'A forwarded every frame from its first dynamic voice frame onward');
    assert.equal(beforeB.hostFrames, 61);
    assert.ok(beforeB.aSpeechRms > 90, `A's speechRms reflects the loud tone (got ${String(beforeB.aSpeechRms)})`);
    assert.ok(afterFifthB !== null);
    assert.equal(afterFifthB.selected, a.id, 'after 5 x 20 ms = 100 ms of quiet B voice, B is still only confirming');
    assert.equal(afterFifthB.bConfirmed, false);
    assert.equal(afterFifthB.bForwarded, 0);
    assert.equal(afterFifthB.bChallengeFrames, 5);
    assert.ok(afterSixthB !== null);
    assert.equal(afterSixthB.selected, b.id, 'B takes over on the 6th frame (120 ms real audio), the exact frame it confirms');
    // B (mean RMS ~65) has no 1.15x energy advantage over loud A, and a
    // steadySignal incumbent is exempt from the relative-energy gate: the
    // confirmed challenger takes over on the exact frame it confirms.
    assert.equal(typeof afterSixthB.aLastVoiceAt, 'number');
    assert.ok(pcmRms(tone(640, 65)) * 1.15 < beforeB.aSpeechRms, 'quiet B has no 1.15x energy advantage over loud A');

    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    assert.equal(diag.arbitration.selectedConnectionId, b.id);
    assert.equal(diag.arbitration.switchCount, 2, 'A dynamic-speech selection, then B immediate takeover');
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.voiceFrames, 41, 'all 41 quiet B frames are voice');
    assert.equal(bDiag.counters.accepted, 41);
    assert.equal(bDiag.counters.forwardedToHost, 41, 'all 41 real B frames reach the Host');
    assert.equal(bDiag.counters.droppedByArbitration, 0);
    assert.equal(aDiag.selected, false);
    assert.equal(aDiag.steadySignal, true);
    assert.equal(aDiag.voiceFrames, 10, 'A voice frames: 8 dynamic speech + 2 before the dense sine becomes stationary; none after steadySignal');
    assert.equal(aDiag.counters.accepted, 101);
    assert.equal(aDiag.counters.forwardedToHost, 66, 'A keeps forwarding through the confirmation ticks (t=0..1300 ms) and stops only after B takes over');
    assert.equal(aDiag.counters.droppedByArbitration, 35);
    assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
    assert.equal(fake.state.sentAudio.length, 66 + 41);
    assert.equal(fake.state.sentAudio[66].bytes.equals(bFrames[0]), true, 'the handover starts with B\'s first real voice frame (real pre-roll)');
    for (let i = 0; i < 41; i += 1) {
      assert.equal(fake.state.sentAudio[66 + i].bytes.equals(bFrames[i % bFrames.length]), true, `B frame ${String(i)} arrives unchanged, in order, with no synthesized silence`);
    }
    assert.equal(fake.state.sentAudio.slice(66, 72).every((entry) => entry.at === start + 1300), true, 'the first 6 B frames are flushed together at confirmation (real 120 ms pre-roll)');
    assert.equal(fake.state.sentAudio.slice(72).every((entry) => entry.at > start + 1300), true);
    let maxHostGap = 0;
    for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
      maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
    }
    assert.ok(maxHostGap < 400, `no Host-side hole >= 400 ms during the takeover (observed max ${String(maxHostGap)} ms)`);
  });
});

test('steady-release fix: an already-steady connection is never picked as a NEW source (selected stays null while it is a slow, unconfirmed noise stream), but it is forwarded unconditionally when it becomes the only unmuted connection', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const noise = tone(640, 60); // 20 ms, constant RMS 60
  const start = 60_000;
  await withScriptedClock(async (clock) => {
    // 150 ms between frames (>120 ms long gap): each isolated voice frame
    // resets the challenge and A never confirms before its window becomes
    // steady. After 50 x 20 ms = 1000 ms of window audio (frame index 49),
    // steadySignal is set while selectedConnectionId is still null.
    for (let i = 0; i < 50; i += 1) {
      await sendAudioAt(gateway, sendA, a.id, noise, clock, start + i * 150);
      assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null, `no selection while A is unconfirmed at frame ${String(i)}`);
    }
    const aDiag = connDiag(gateway, a.id);
    assert.equal(aDiag.steadySignal, true, 'A is steadySignal after 1000 ms of window audio despite 150 ms frame spacing');
    assert.equal(aDiag.steadySignalSince, start + 49 * 150);
    assert.equal(aDiag.selected, false);
    assert.equal(aDiag.challengeFrames, 0, 'the steady connection keeps no challenge evidence');
    assert.equal(aDiag.challengeConfirmed, false);
    assert.equal(aDiag.counters.accepted, 50);
    assert.equal(aDiag.counters.forwardedToHost, 0, 'a steady stream is not chosen as a new source in multi-connection arbitration');
    assert.equal(aDiag.counters.droppedByArbitration, 50);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.switchCount, 0);
    assert.equal(fake.state.sentAudio.length, 0);
  });
  // B leaves: A is now the only unmuted connection, so H1 selects it and
  // forwards its frames unconditionally, steady or not.
  b.close();
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.mode === 'single'
    && gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A unique and selected after B closes');
  const before = fake.state.sentAudio.length;
  const steadyFrame = tone(640, 60);
  sendA.audio(steadyFrame);
  await waitUntil(() => fake.state.sentAudio.length === before + 1, 2000, 'unique steady A frame forwarded');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(steadyFrame), true, 'the only unmuted connection passes every frame, including steadySignal noise');
  const uniqueDiag = connDiag(gateway, a.id);
  assert.equal(uniqueDiag.selected, true);
  assert.equal(uniqueDiag.steadySignal, true);
  assert.equal(uniqueDiag.counters.forwardedToHost >= 1, true);
});

test('L-a: evidence before a single >120 ms gap never counts toward confirmation or handover; 2 loud frames + 300 ms pause + 4 frames (only 80 ms after the gap) cannot confirm at the 4th post-gap frame', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aVoice = tone(1024, 2500); // 32 ms, constant loud voice (>=1024 RMS: never steady)
  // 20 ms dynamic voice burst (constant-envelope dense bursts are stationary
  // noise now; the L-a gap rule is what this test pins down).
  const bFrames = [400, 460, 360, 440, 380, 420, 500, 340].map((amplitude) => tone(640, amplitude));
  const zero = silence(1024);
  const bTimes = new Set([400, 420, 720, 740, 760, 780, 800, 820]);
  let bIndex = 0;
  const start = 80_000;
  let at780 = null;
  let at800 = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= 44; tick += 1) {
      const offset = tick * 20;
      const at = start + offset;
      // A speaks its opening phrase, gets selected at t=60 ms, then streams
      // digital silence (MOSS VAD input) so only the L-a evidence rule — not
      // the relative-energy gate — decides whether B may take over.
      await sendAudioAt(gateway, sendA, a.id, offset <= 60 ? aVoice : zero, clock, at);
      if (!bTimes.has(offset)) continue;
      await sendAudioAt(gateway, sendB, b.id, bFrames[bIndex], clock, at);
      bIndex += 1;
      const bDiag = connDiag(gateway, b.id);
      const snapshot = {
        selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
        forwarded: bDiag.counters.forwardedToHost,
        accepted: bDiag.counters.accepted,
        dropped: bDiag.counters.droppedByArbitration,
        challengeFrames: bDiag.challengeFrames,
        confirmed: bDiag.challengeConfirmed,
      };
      if (offset === 780) at780 = snapshot;
      if (offset === 800) at800 = snapshot;
    }
    assert.equal(at780.selected, a.id, 'at t=780 only 4 post-gap frames = 80 ms exist after the newest long gap; B must not be selected');
    assert.equal(at780.confirmed, false, 'the two pre-gap frames (40 ms) cannot make 80 ms post-gap audio reach 120 ms');
    assert.equal(at780.challengeFrames, 4, 'diagnostics count only the 4 frames after the newest long gap');
    assert.equal(at780.forwarded, 0);
    assert.equal(at780.accepted, 6);
    assert.equal(at780.dropped, 6);
    assert.equal(at800.selected, a.id, 't=800: 5 post-gap frames = 100 ms is still below the 120 ms requirement');
    assert.equal(at800.confirmed, false);
    assert.equal(at800.challengeFrames, 5);
    assert.equal(at800.forwarded, 0);

    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    const bDiag = connDiag(gateway, b.id);
    assert.equal(diag.arbitration.selectedConnectionId, b.id, 'B confirms only at t=820 with 6 post-gap frames = 120 ms');
    assert.equal(diag.arbitration.switchCount, 2, 'A initial selection, then B');
    assert.equal(bDiag.selected, true);
    assert.equal(bDiag.voiceFrames, 8, 'all 8 loud B frames are individually voice');
    assert.equal(bDiag.counters.accepted, 8);
    assert.equal(bDiag.counters.forwardedToHost, 6, 'exactly the 6 post-gap frames = 120 ms real audio are handed over');
    assert.equal(bDiag.counters.droppedByArbitration, 2, 'the 2 pre-gap frames were discarded from the pre-roll and stay dropped');
    assert.equal(bDiag.counters.accepted, bDiag.counters.forwardedToHost + bDiag.counters.droppedByMute + bDiag.counters.droppedByArbitration);
    const deliveredB = fake.state.sentAudio.slice(-6);
    assert.equal(deliveredB.length, 6, 'the Host receives 6 B frames (never the stale 2-frame burst)');
    assert.equal(
      deliveredB.map((entry) => entry.bytes.toString('hex')).join('|'),
      bFrames.slice(2).map((frame) => frame.toString('hex')).join('|'),
      'exactly the 6 post-gap real frames are handed over, in order',
    );
    assert.equal(deliveredB.every((entry) => entry.at === start + 820), true, 'the 6 real post-gap frames are flushed together at confirmation (t=820), not earlier');
    const bHex = new Set(bFrames.map((frame) => frame.toString('hex')));
    assert.equal(fake.state.sentAudio.some((entry) => bHex.has(entry.bytes.toString('hex')) && entry.at < start + 820), false, 'no B frame reaches the Host before confirmation');
    assert.equal(aDiag.selected, false);
    assert.equal(aDiag.counters.accepted, 45);
    assert.ok(aDiag.counters.forwardedToHost > 0, 'A was selected and forwarded before B confirmed');
    assert.ok(aDiag.counters.droppedByArbitration > 0, 'A frames are withheld while B has live voice evidence and after the handover');
    assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
    assert.equal(fake.state.sentAudio.length, aDiag.counters.forwardedToHost + 6);
  });
});

test('L-b: steadySignal uses the sum of window AUDIO durations (not wall-clock): 100 ms-cadence constant RMS100 is not steady at 1 s wall / 11 frames, only after 50 frames (1000 ms audio)', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const frame = tone(640, 100); // 20 ms constant RMS 100
  const start = 90_000;
  await withScriptedClock(async (clock) => {
    for (let i = 0; i < 50; i += 1) {
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + i * 100);
      const entry = connDiag(gateway, a.id);
      if (i === 10) {
        assert.equal(clock.now() - start, 1000);
        assert.equal(entry.rmsHistoryFrames, 11);
        assert.equal(entry.steadySignal, false, '1 s of wall clock with only 11 x 20 ms = 220 ms of audio must not set steadySignal');
        assert.equal(entry.steadySignalSince, null);
        assert.equal(entry.dynamicSpeechEver, true, 'sparse constant-envelope voice frames are still voicelike evidence');
        assert.equal(entry.selected, false, 'but with no energy dynamics (CV/swing 0) they cannot win a cold-start election');
      }
      if (i === 48) {
        assert.equal(entry.steadySignal, false, '49 x 20 ms = 980 ms of window audio is still below 1000 ms');
        assert.equal(entry.steadySignalSince, null);
      }
    }
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    assert.equal(aDiag.steadySignal, true, '50 x 20 ms = 1000 ms of window audio sets steadySignal');
    assert.equal(aDiag.steadySignalSince, start + 49 * 100, 'steady starts on the 50th frame (t = 4900 ms), not at wall t = 1000 ms');
    assert.equal(aDiag.voiceFrames, 49);
    assert.equal(aDiag.classifiedAsNoiseFrames, 1);
    assert.equal(aDiag.lastNoiseReason, 'steadySignal');
    assert.equal(diag.arbitration.selectedConnectionId, null, 'the constant-envelope sparse stream is never selected as a new source');
    assert.equal(aDiag.counters.accepted, 50);
    assert.equal(aDiag.counters.forwardedToHost, 0);
    assert.equal(aDiag.counters.droppedByArbitration, 50);
    assert.ok(b.id > 0);
  });
});

test('L-b: a reconnect-style burst (20 ms frames every 1 ms) reaches steadySignal once the window holds 1000 ms of audio, with a wall-clock span far below 1 s', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const frame = tone(640, 60); // 20 ms constant RMS 60
  const start = 100_000;
  await withScriptedClock(async (clock) => {
    for (let i = 0; i < 110; i += 1) {
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + i);
      const entry = connDiag(gateway, a.id);
      if (i === 49) {
        assert.equal(clock.now() - start, 49, 'the wall-clock span is only 49 ms');
        assert.equal(entry.steadySignal, true, '50 x 20 ms = 1000 ms of window audio sets steadySignal despite the burst');
        assert.equal(entry.steadySignalSince, start + 49);
      }
      if (i === 51) {
        assert.equal(entry.steadySignal, true, 'the flag survives the 52-frame window turnover (old wall-clock check never set it)');
        assert.equal(entry.rmsHistoryFrames, 52);
      }
    }
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    assert.equal(diag.arbitration.selectedConnectionId, null);
    assert.equal(aDiag.steadySignal, true);
    assert.equal(aDiag.voiceFrames, 0, 'the dense constant burst is stationary residue from the start (leading frames rolled back)');
    assert.equal(aDiag.classifiedAsNoiseFrames, 110);
    assert.equal(aDiag.dynamicSpeechEver, false);
    assert.equal(aDiag.counters.accepted, 110);
    assert.equal(aDiag.counters.forwardedToHost, 0);
    assert.equal(aDiag.counters.droppedByArbitration, 110);
    assert.equal(aDiag.rmsHistoryFrames, 52);
    assert.equal(fake.state.sentAudio.length, 0, 'a burst-delivered stationary stream never reaches the Host');
    assert.ok(b.id > 0);
  });
});

test('L-b: short 10 ms frames extend the duration-aware window beyond 52 frames so steadySignal still sets at 1000 ms of audio', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const frame = tone(320, 60); // 10 ms constant RMS 60
  const start = 110_000;
  await withScriptedClock(async (clock) => {
    for (let i = 0; i < 110; i += 1) {
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + i * 5);
      const entry = connDiag(gateway, a.id);
      if (i === 51) {
        assert.equal(entry.rmsHistoryFrames, 52);
        assert.equal(entry.steadySignal, false, '52 x 10 ms = 520 ms of audio is below 1000 ms; the window must extend instead of turning over');
      }
      if (i === 99) {
        assert.equal(entry.steadySignal, true, '100 x 10 ms = 1000 ms of window audio sets steadySignal');
        assert.equal(entry.steadySignalSince, start + 99 * 5);
        assert.equal(entry.rmsHistoryFrames, 100, 'the window grew to 100 x 10 ms frames to cover the 1 s requirement');
      }
    }
    const diag = gateway.getUplinkDiagnostics();
    const aDiag = connDiag(gateway, a.id);
    assert.equal(diag.arbitration.selectedConnectionId, null);
    assert.equal(aDiag.steadySignal, true);
    assert.equal(aDiag.voiceFrames, 0);
    assert.equal(aDiag.classifiedAsNoiseFrames, 110);
    assert.equal(aDiag.lastNoiseReason, 'steadySignal');
    assert.equal(aDiag.counters.accepted, 110);
    assert.equal(aDiag.counters.forwardedToHost, 0);
    assert.equal(aDiag.counters.droppedByArbitration, 110);
    assert.equal(aDiag.rmsHistoryFrames, 100, 'the window stays at 100 x 10 ms = 1000 ms after the trim');
    assert.ok(b.id > 0);
  });
});

/* A5. sparse challenger vs a steady incumbent; Low-5.3 steady-clear grace     */
/* -------------------------------------------------------------------------- */

/**
 * Black-box sparse-challenger probe (review Medium): A first wins the initial
 * selection with 8 dynamic quiet speech frames (a flat warm-up residue stream
 * is never selected), then streams a constant RMS 100 20 ms sine every 20 ms
 * (steadySignal once the window is all constant and holds >=1 s of audio).
 * From tick 60 B sends `frames` 20 ms
 * real voice frames, one every `cadenceMs` (100 or 120). A keeps streaming for
 * 30 more ticks after B's last frame so a never-confirming challenge is
 * visibly over. Returns the snapshots the tests assert on.
 */
async function runSparseChallengerProbe({ cadenceMs, frames }) {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const steady = sineWave(640, 100); // 20 ms, 500 Hz sine at RMS 100
  const speech = QUIET_SPEECH_CV.map((amplitude) => tone(640, amplitude));
  const aFrames = [];
  const bVoice = tone(640, 500); // 20 ms real voice frame
  const start = 150_000;
  const cadenceTicks = cadenceMs / 20;
  const lastBTick = 60 + (frames - 1) * cadenceTicks;
  const endTick = lastBTick + 30;
  let beforeB = null;
  let afterLastB = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= endTick; tick += 1) {
      const at = start + tick * 20;
      const aFrame = tick < speech.length ? speech[tick] : steady;
      aFrames.push(aFrame);
      await sendAudioAt(gateway, sendA, a.id, aFrame, clock, at);
      if (tick === 59) {
        beforeB = {
          steady: connDiag(gateway, a.id).steadySignal,
          lastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          aForwarded: connDiag(gateway, a.id).counters.forwardedToHost,
        };
      }
      const sinceB = tick - 60;
      if (sinceB >= 0 && sinceB % cadenceTicks === 0) {
        const index = sinceB / cadenceTicks;
        if (index < frames) {
          await sendAudioAt(gateway, sendB, b.id, bVoice, clock, at);
          if (index === frames - 1) {
            afterLastB = {
              selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
              bForwarded: connDiag(gateway, b.id).counters.forwardedToHost,
              bChallengeFrames: connDiag(gateway, b.id).challengeFrames,
              bConfirmed: connDiag(gateway, b.id).challengeConfirmed,
              bSelected: connDiag(gateway, b.id).selected,
              aForwarded: connDiag(gateway, a.id).counters.forwardedToHost,
              aDropped: connDiag(gateway, a.id).counters.droppedByArbitration,
              hostFrames: fake.state.sentAudio.length,
            };
          }
        }
      }
    }
  });
  let maxHostGap = 0;
  for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
    maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
  }
  return {
    fake, gateway, a, b, start, steady, bVoice, aFrames, beforeB, afterLastB, maxHostGap,
    endTick, lastBTick,
  };
}

test('sparse challenger vs steady incumbent (100 ms cadence, 6 frames = 120 ms voice): the steady incumbent keeps forwarding right up to the handover, so the Host max gap is 20 ms (<400 ms)', async () => {
  const probe = await runSparseChallengerProbe({ cadenceMs: 100, frames: 6 });
  const { fake, gateway, a, b, start, bVoice, beforeB, afterLastB, maxHostGap } = probe;
  assert.ok(beforeB !== null);
  assert.equal(beforeB.steady, true, 'A (selected by dynamic speech, now constant RMS 100 sine) is steadySignal before B starts');
  assert.equal(beforeB.selected, a.id, 'the steady A is the selected source while B is idle');
  assert.equal(beforeB.aForwarded, 60, 'A forwarded every one of its 60 frames before B starts');
  assert.ok(afterLastB !== null);
  // 6 sparse frames (20 ms voice every 100 ms) reach 120 ms of real audio on
  // the 6th frame at t=+500 ms and confirm there.
  assert.equal(afterLastB.selected, b.id, 'B is selected on its 6th voice frame (120 ms of real audio)');
  assert.equal(afterLastB.bSelected, true);
  assert.equal(afterLastB.bForwarded, 6);
  assert.equal(afterLastB.aForwarded, probe.lastBTick + 1, 'A keeps forwarding its steady frames until the handover tick, then stops');
  assert.equal(afterLastB.aDropped, 0, 'no A frame was withheld while B was confirming (ticks 60..85 all forwarded)');

  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  const bDiag = connDiag(gateway, b.id);
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.switchCount, 2, 'A dynamic-speech selection, then B');
  assert.equal(bDiag.voiceFrames, 6, 'all six sparse B frames are classified as voice');
  assert.equal(bDiag.counters.accepted, 6);
  assert.equal(bDiag.counters.forwardedToHost, 6);
  assert.equal(bDiag.counters.droppedByArbitration, 0);
  assert.equal(aDiag.steadySignal, true);
  // A is steady (noise) but keeps forwarding: ticks 0..85 inclusive = 86
  // forwarded; the 30 ticks after the handover are dropped because B is now
  // the selected source.
  assert.equal(aDiag.counters.accepted, probe.endTick + 1);
  assert.equal(aDiag.counters.forwardedToHost, probe.lastBTick + 1);
  assert.equal(aDiag.counters.droppedByArbitration, 30);
  assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
  assert.equal(fake.state.sentAudio.length, aDiag.counters.forwardedToHost + 6);

  // B's handover starts at its FIRST real voice frame (real pre-roll, never
  // synthesized/zero-filled), and the 6 retained real frames are flushed
  // together at confirmation, in order.
  const firstB = aDiag.counters.forwardedToHost;
  for (let i = 0; i < 6; i += 1) {
    assert.equal(fake.state.sentAudio[firstB + i].bytes.equals(bVoice), true, `B frame ${String(i)} reaches the Host unchanged, in order`);
    assert.equal(fake.state.sentAudio[firstB + i].at, start + 60 * 20 + 5 * 100, `B frame ${String(i)} is flushed from the real pre-roll at confirmation`);
  }
  assert.equal(
    fake.state.sentAudio.slice(0, firstB).map((entry) => entry.bytes.toString('hex')).join('|'),
    probe.aFrames.slice(0, firstB).map((frame) => frame.toString('hex')).join('|'),
    'only real A frames (dynamic speech then steady frames) preceded the handover, in order',
  );
  assert.ok(maxHostGap <= 120, `sparse 100 ms challenger must not create a Host hole (observed max ${String(maxHostGap)} ms)`);
  assert.ok(maxHostGap < 400, `no Host gap >=400 ms (observed max ${String(maxHostGap)} ms)`);
});

test('sparse challenger vs steady incumbent (120 ms cadence, 6 frames = 600 ms wall, 120 ms voice): the steady incumbent keeps forwarding right up to the handover, so the Host max gap is 20 ms (<400 ms)', async () => {
  const probe = await runSparseChallengerProbe({ cadenceMs: 120, frames: 6 });
  const { fake, gateway, a, b, start, bVoice, beforeB, afterLastB, maxHostGap } = probe;
  assert.ok(beforeB !== null);
  assert.equal(beforeB.steady, true, 'A is steadySignal before B starts');
  assert.equal(beforeB.selected, a.id);
  assert.equal(beforeB.aForwarded, 60);
  assert.ok(afterLastB !== null);
  // Worst-case legal cadence: 20 ms voice every 120 ms; 6 frames = 120 ms
  // audio confirm at t=+600 ms (the 800 ms evidence window keeps the first).
  assert.equal(afterLastB.selected, b.id, 'B is selected on its 6th voice frame after 600 ms of wall clock');
  assert.equal(afterLastB.bSelected, true);
  assert.equal(afterLastB.bForwarded, 6);

  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  const bDiag = connDiag(gateway, b.id);
  assert.equal(diag.arbitration.selectedConnectionId, b.id);
  assert.equal(diag.arbitration.switchCount, 2, 'A dynamic-speech selection, then B');
  assert.equal(bDiag.voiceFrames, 6);
  assert.equal(bDiag.counters.accepted, 6);
  assert.equal(bDiag.counters.forwardedToHost, 6, 'every sparse voice frame, including the first at t=+0, is handed over');
  assert.equal(bDiag.counters.droppedByArbitration, 0);
  assert.equal(aDiag.steadySignal, true);
  assert.equal(aDiag.counters.accepted, probe.endTick + 1);
  assert.equal(aDiag.counters.forwardedToHost, probe.lastBTick + 1);
  assert.equal(aDiag.counters.droppedByArbitration, 30);
  assert.equal(fake.state.sentAudio.length, aDiag.counters.forwardedToHost + 6);

  const firstB = aDiag.counters.forwardedToHost;
  for (let i = 0; i < 6; i += 1) {
    assert.equal(fake.state.sentAudio[firstB + i].bytes.equals(bVoice), true, `B frame ${String(i)} reaches the Host unchanged, in order`);
    assert.equal(fake.state.sentAudio[firstB + i].at, start + 60 * 20 + 5 * 120, `B frame ${String(i)} is flushed from the real pre-roll at confirmation`);
  }
  assert.equal(
    fake.state.sentAudio.slice(0, firstB).map((entry) => entry.bytes.toString('hex')).join('|'),
    probe.aFrames.slice(0, firstB).map((frame) => frame.toString('hex')).join('|'),
    'only real A frames (dynamic speech then steady frames) preceded the handover, in order',
  );
  assert.ok(maxHostGap <= 120, `sparse 120 ms challenger must not create a Host hole (observed max ${String(maxHostGap)} ms)`);
  assert.ok(maxHostGap < 400, `no Host gap >=400 ms (observed max ${String(maxHostGap)} ms)`);
});

test('5 sparse voice frames that never confirm (100 ms of audio): the steady incumbent keeps forwarding every frame; Host max gap is 20 ms and B is never selected/forwarded', async () => {
  const probe = await runSparseChallengerProbe({ cadenceMs: 100, frames: 5 });
  const { fake, gateway, a, b, beforeB, afterLastB, maxHostGap } = probe;
  assert.ok(beforeB !== null);
  assert.equal(beforeB.steady, true);
  assert.equal(beforeB.selected, a.id);
  assert.equal(beforeB.aForwarded, 60);
  assert.ok(afterLastB !== null);
  assert.equal(afterLastB.selected, a.id, '5 frames = 100 ms audio is below the 120 ms confirmation threshold: A stays selected');
  assert.equal(afterLastB.bSelected, false);
  assert.equal(afterLastB.bConfirmed, false);
  assert.equal(afterLastB.bChallengeFrames, 5);
  assert.equal(afterLastB.bForwarded, 0, 'the unconfirmed challenger is never handed over');
  assert.equal(afterLastB.hostFrames, probe.lastBTick + 1, 'A frames through the last challenge tick were all still forwarded');
  assert.equal(afterLastB.aDropped, 0, 'the steady incumbent was never withheld while B had live voice evidence');

  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  const bDiag = connDiag(gateway, b.id);
  assert.equal(diag.arbitration.selectedConnectionId, a.id, 'A remains the selected source after the unconfirmed challenge');
  assert.equal(diag.arbitration.switchCount, 1, 'A was selected once (warm-up) and never released/re-selected');
  assert.equal(aDiag.selected, true);
  assert.equal(aDiag.steadySignal, true);
  assert.equal(aDiag.counters.accepted, probe.endTick + 1);
  assert.equal(aDiag.counters.forwardedToHost, probe.endTick + 1, 'every A frame is forwarded, including the 5-frame challenge window and after it');
  assert.equal(aDiag.counters.droppedByArbitration, 0, 'the steady incumbent is never withheld while B has live voice evidence');
  assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
  assert.equal(bDiag.counters.accepted, 5);
  assert.equal(bDiag.counters.forwardedToHost, 0);
  assert.equal(bDiag.counters.droppedByArbitration, 5);
  assert.equal(bDiag.challengeConfirmed, false);
  assert.equal(fake.state.sentAudio.length, probe.endTick + 1, 'the Host received a real A frame for every tick, never a hole');
  assert.equal(
    fake.state.sentAudio.map((entry) => entry.bytes.toString('hex')).join('|'),
    probe.aFrames.map((frame) => frame.toString('hex')).join('|'),
    'only real A frames, in order, no zero fill',
  );
  assert.ok(maxHostGap <= 120, `5 unconfirmed sparse frames must not create a Host hole (observed max ${String(maxHostGap)} ms)`);
  assert.ok(maxHostGap < 400, `no Host gap >=400 ms (observed max ${String(maxHostGap)} ms)`);
});

test('N1 retained for a NON-steady incumbent: its non-voice frames are withheld while a challenger has live voice evidence and resume once that evidence is stale; voice frames keep flowing', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aVoice = tone(1024, 2500); // 32 ms loud voice, RMS 2500 >= 1024: never steady
  const aSilence = silence(1024);
  // 20 ms dynamic voice frames (a flat dense burst would be stationary noise).
  const bVoices = [400, 480, 360, 440, 380].map((amplitude) => tone(640, amplitude));
  const start = 170_000;
  const bTicks = new Set([5, 6, 7, 8, 9]); // 5 frames = 100 ms audio: never confirms
  let midChallenge = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= 18; tick += 1) {
      const at = start + tick * 20;
      await sendAudioAt(gateway, sendA, a.id, tick <= 5 ? aVoice : aSilence, clock, at);
      if (bTicks.has(tick)) await sendAudioAt(gateway, sendB, b.id, bVoices[tick - 5], clock, at);
      if (tick === 12) {
        midChallenge = {
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          aForwarded: connDiag(gateway, a.id).counters.forwardedToHost,
          aDropped: connDiag(gateway, a.id).counters.droppedByArbitration,
          bChallengeFrames: connDiag(gateway, b.id).challengeFrames,
          bConfirmed: connDiag(gateway, b.id).challengeConfirmed,
        };
      }
    }
  });
  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  const bDiag = connDiag(gateway, b.id);
  assert.ok(midChallenge !== null);
  assert.equal(midChallenge.selected, a.id);
  assert.equal(midChallenge.bConfirmed, false, '100 ms of B voice is not confirmed');
  assert.ok(midChallenge.bChallengeFrames >= 1, 'B has live (unconfirmed) voice evidence');
  assert.equal(midChallenge.aForwarded, 6, 'only A\'s six voice frames were forwarded; the silence frames during B\'s live evidence were not');
  assert.equal(midChallenge.aDropped, 7, 'ticks 6..12 non-voice A frames were withheld while B had live voice evidence');
  // Voice frames from A keep flowing while B is challenging (they are not
  // withheld by N1), and the withheld silence frames are never zero-filled.
  assert.equal(aDiag.voiceFrames, 6);
  assert.equal(aDiag.lastVoiceClass, 'noise', 'A is not steady: the last frame was simply non-voice');
  assert.equal(aDiag.steadySignal, false);
  assert.equal(diag.arbitration.selectedConnectionId, a.id, 'the non-steady incumbent is kept while the challenger stays unconfirmed');
  assert.equal(diag.arbitration.switchCount, 1);
  // Withheld: ticks 6..15 (t=+120..+300 ms, B's last voice frame + 120 ms).
  // Forwarded silence: ticks 16..18 (t=+320..+360 ms), after the evidence aged out.
  assert.equal(aDiag.counters.accepted, 19);
  assert.equal(aDiag.counters.forwardedToHost, 9, '6 voice frames + the 3 non-voice frames after B\'s evidence became stale');
  assert.equal(aDiag.counters.droppedByArbitration, 10);
  assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
  assert.equal(bDiag.counters.accepted, 5);
  assert.equal(bDiag.counters.forwardedToHost, 0);
  assert.equal(bDiag.counters.droppedByArbitration, 5);
  assert.equal(bDiag.selected, false);
  assert.equal(fake.state.sentAudio.length, 9);
  assert.equal(fake.state.sentAudio.slice(0, 6).every((entry) => entry.bytes.equals(aVoice)), true, 'A\'s voice frames reached the Host while B was challenging');
  for (let i = 0; i < 3; i += 1) {
    const entry = fake.state.sentAudio[6 + i];
    assert.equal(entry.bytes.equals(aSilence), true, `A silence frame ${String(i)} forwarded unchanged after the evidence expired (no synthesized frames)`);
    assert.equal(entry.at, start + (16 + i) * 20, 'non-voice forwarding only resumes after B\'s live voice evidence is stale');
  }
});

test('steady warm-up filler (D + C): a unique connection selected while it streams steady residue is NOT reported as the source once a second connection exists and steady clears, yet it keeps forwarding its real stream (no Host hole) and resumes as source when dynamic quiet speech returns', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const sendA = makeSender(a);
  const residue = tone(640, 32); // 20 ms constant RMS 32 residue: below the voice floor, never voice
  const clearFrames = [8, 24, 12, 30, 10, 26].map((amplitude) => tone(640, amplitude)); // low-level fluctuations: RMS 8 clears steady via CV >= 0.10, all still non-voice
  const speech = QUIET_SPEECH_CV.map((amplitude) => tone(640, amplitude)); // 20 ms quiet voice frames
  const start = 190_000;
  const frames = [];
  let beforeClear = null;
  let afterClear = null;
  let beforeSpeech = null;
  let speechTicks = [];
  await withScriptedClock(async (clock) => {
    // Phase 1: A is the ONLY unmuted connection and streams constant RMS 32
    // residue every 20 ms. It never produces voice evidence (lastVoiceAt stays
    // null) and becomes steadySignal at frame 49 (50 x 20 ms = 1000 ms audio);
    // H1 still forwards every frame.
    for (let tick = 0; tick <= 49; tick += 1) {
      const frame = residue;
      frames.push(frame);
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + tick * 20);
    }
    await waitUntilReal(() => connDiag(gateway, a.id).steadySignal === true, 3000, 'A steady before B joins');
    // Phase 2: B opens (unmuted, idle). Now multi-connection arbitration
    // applies; the steady, never-voice incumbent must not be released.
    const b = await connectClient(port);
    await waitUntilReal(() => gateway.getUplinkDiagnostics().arbitration.unmutedConnections === 2, 3000, 'two unmuted connections');
    beforeClear = {
      steady: connDiag(gateway, a.id).steadySignal,
      lastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
      selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
      forwarded: connDiag(gateway, a.id).counters.forwardedToHost,
      hostFrames: fake.state.sentAudio.length,
    };
    // Phase 3: A's residue becomes fluctuating low-level noise (still well
    // below RMS 36, so still no voice evidence). The first frame (RMS 8) lifts
    // the window CV to >= 0.10 and clears steadySignal at t = start + 1000.
    for (let tick = 50; tick <= 55; tick += 1) {
      const frame = clearFrames[tick - 50];
      frames.push(frame);
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + tick * 20);
      if (tick === 50) {
        afterClear = {
          steady: connDiag(gateway, a.id).steadySignal,
          lastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          forwarded: connDiag(gateway, a.id).counters.forwardedToHost,
          hostFrames: fake.state.sentAudio.length,
        };
      }
    }
    beforeSpeech = {
      steady: connDiag(gateway, a.id).steadySignal,
      lastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
      selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
      forwarded: connDiag(gateway, a.id).counters.forwardedToHost,
      hostFrames: fake.state.sentAudio.length,
    };
    // Phase 4: quiet speech returns at the worst legal cadence: 20 ms voice
    // every 120 ms, the first voice frame at t = start + 1120 (120 ms after
    // the steady clear), so the grace (<= 1000 ms) bridges the whole gap.
    speechTicks = [56, 62, 68, 74, 80, 86, 92, 98];
    for (let i = 0; i < speechTicks.length; i += 1) {
      const tick = speechTicks[i];
      const frame = speech[i % speech.length];
      frames.push(frame);
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + tick * 20);
    }
    assert.ok(b.id > 0);
  });
  assert.ok(beforeClear !== null && afterClear !== null && beforeSpeech !== null);
  assert.equal(beforeClear.steady, true);
  assert.equal(beforeClear.lastVoiceAt, null, 'A produced no voice evidence during its whole steady segment');
  assert.equal(beforeClear.selected, a.id, 'A was the unique connection before B joined');
  assert.equal(beforeClear.forwarded, 50);
  assert.equal(beforeClear.hostFrames, 50);
  assert.equal(afterClear.steady, false, 'CV >= 0.10 clears steadySignal on the RMS 8 fluctuation frame');
  assert.equal(afterClear.lastVoiceAt, null, 'the clearing frame itself is still below the voice floor: no voice evidence yet');
  assert.equal(afterClear.selected, null, 'once multi-connection arbitration applies, the steady-warm-up-only incumbent is no longer reported as the uplink source');
  assert.equal(afterClear.forwarded, 51, 'the clearing frame itself is still forwarded');
  assert.equal(beforeSpeech.steady, false);
  assert.equal(beforeSpeech.lastVoiceAt, null);
  assert.equal(beforeSpeech.selected, null, 'A remains a held forwarding filler (not the reported source) while only low-level noise continues');
  assert.equal(beforeSpeech.forwarded, 56, 'all six non-voice post-clear frames were forwarded');
  assert.equal(beforeSpeech.hostFrames, 56);

  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  assert.equal(diag.arbitration.selectedConnectionId, a.id, 'A is reported as the source again once dynamic quiet speech returns');
  assert.equal(diag.arbitration.switchCount, 1, 'A was selected once (as the unique connection) and never released/re-selected');
  assert.equal(aDiag.selected, true);
  assert.equal(aDiag.steadySignal, false);
  assert.equal(aDiag.dynamicSpeechEver, true);
  assert.equal(aDiag.steadyHeld, false);
  assert.equal(typeof aDiag.lastVoiceAt, 'number', 'the first quiet speech frame restores voice evidence');
  assert.ok(aDiag.voiceFrames >= 6, `quiet speech frames after the steady segment are classified voice (got ${String(aDiag.voiceFrames)})`);
  assert.equal(aDiag.counters.accepted, frames.length);
  assert.equal(aDiag.counters.forwardedToHost, frames.length, 'every real frame (steady, clearing/silence, quiet speech) reaches the Host exactly once');
  assert.equal(aDiag.counters.droppedByArbitration, 0);
  assert.equal(fake.state.sentAudio.length, frames.length);
  assert.equal(
    fake.state.sentAudio.map((entry) => entry.bytes.toString('hex')).join('|'),
    frames.map((frame) => frame.toString('hex')).join('|'),
    'the Host receives the real frames in order with no synthesized frames or zeros inserted',
  );
  let maxHostGap = 0;
  for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
    maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
  }
  assert.ok(maxHostGap <= 120, `no Host hole after the steady clear (observed max ${String(maxHostGap)} ms)`);
  assert.ok(maxHostGap < 400, `no Host gap >=400 ms after the steady clear (observed max ${String(maxHostGap)} ms)`);
});

test('steady filler guard: a steady-warm-up-only incumbent whose flag cleared is never reported as the source once a second connection is open, is never released, and keeps forwarding every real frame continuously (no Host hole)', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const sendA = makeSender(a);
  const residue = tone(640, 32); // 20 ms constant RMS 32 residue: never voice
  // After the steady clear (RMS 8 at t=+1000) keep sending real, fluctuating
  // low-level noise well below the RMS 36 voice floor: never voice evidence.
  const lowNoise = [8, 24, 12, 30, 10, 26, 16, 32].map((amplitude) => tone(640, amplitude));
  const start = 210_000;
  let atGraceEnd = null;
  await withScriptedClock(async (clock) => {
    for (let tick = 0; tick <= 49; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, residue, clock, start + tick * 20);
    }
    await waitUntilReal(() => connDiag(gateway, a.id).steadySignal === true, 3000, 'A steady before B joins');
    const b = await connectClient(port);
    await waitUntilReal(() => gateway.getUplinkDiagnostics().arbitration.unmutedConnections === 2, 3000, 'two unmuted connections');
    for (let tick = 50; tick <= 110; tick += 1) {
      const frame = lowNoise[(tick - 50) % lowNoise.length];
      await sendAudioAt(gateway, sendA, a.id, frame, clock, start + tick * 20);
      if (tick === 100) {
        atGraceEnd = {
          selected: gateway.getUplinkDiagnostics().arbitration.selectedConnectionId,
          forwarded: connDiag(gateway, a.id).counters.forwardedToHost,
          steady: connDiag(gateway, a.id).steadySignal,
          lastVoiceAt: connDiag(gateway, a.id).lastVoiceAt,
        };
      }
      if (tick === 101) {
        assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null, 'A is a held filler, never the reported source, while the second connection is open');
        assert.equal(connDiag(gateway, a.id).counters.forwardedToHost, 102, 't=0..+1020 ms inclusive = 102 frames forwarded (no hole)');
      }
    }
    assert.ok(b.id > 0);
  });
  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  assert.ok(atGraceEnd !== null);
  assert.equal(atGraceEnd.steady, false);
  assert.equal(atGraceEnd.lastVoiceAt, null, 'A never produced voice evidence');
  assert.equal(atGraceEnd.selected, null, 'A is forwarding as a held filler but is not reported as the source');
  assert.equal(atGraceEnd.forwarded, 101, 't=0..+1000 ms inclusive are forwarded');
  assert.equal(diag.arbitration.selectedConnectionId, null, 'the residual connection stays a filler and is never reported as the source');
  assert.equal(diag.arbitration.switchCount, 1, 'A was selected once (as the unique connection) and never released/re-selected');
  assert.equal(aDiag.selected, false);
  assert.equal(aDiag.steadySignal, false);
  assert.equal(aDiag.steadyHeld, true, 'held for continuous forwarding without being the uplink source');
  assert.equal(aDiag.lastVoiceAt, null);
  assert.equal(aDiag.counters.accepted, 111);
  assert.equal(aDiag.counters.forwardedToHost, 111, 'every real frame keeps flowing (no >=400 ms Host hole)');
  assert.equal(aDiag.counters.droppedByArbitration, 0);
  assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
  assert.equal(fake.state.sentAudio.length, 111);
  let maxHostGap = 0;
  for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
    maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
  }
  assert.ok(maxHostGap <= 120, `continuous forwarding keeps the Host gap bounded (observed max ${String(maxHostGap)} ms)`);
});

test('C guard: a single-connection incumbent with no voice evidence yet is KEPT (never re-elected) when a second unmuted connection opens; its real frames keep flowing until a confirmed challenger exists', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const sendA = makeSender(a);
  // Fluctuating low-level residue (RMS 20-34, all below the RMS 36 voice
  // floor): never voice evidence and never steadySignal (CV ~0.2).
  const lowNoise = [20, 24, 28, 32, 34, 30, 26, 22].map((amplitude) => tone(640, amplitude));
  const start = 230_000;
  let b = null;
  await withScriptedClock(async (clock) => {
    // A is initially the ONLY unmuted connection: H1 selected it and forwarded
    // all of these real non-voice frames (single mode bypasses arbitration).
    for (let tick = 0; tick <= 9; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, lowNoise[tick % lowNoise.length], clock, start + tick * 20);
    }
    assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, a.id);
    assert.equal(connDiag(gateway, a.id).steadySignal, false);
    assert.equal(connDiag(gateway, a.id).lastVoiceAt, null);
    assert.equal(connDiag(gateway, a.id).counters.forwardedToHost, 10);
    // B opens (unmuted, idle): A is the original single-connection incumbent
    // and must stay selected until some confirmed challenger replaces it.
    b = await connectClient(port);
    assert.equal(gateway.getUplinkDiagnostics().arbitration.unmutedConnections, 2);
    for (let tick = 10; tick <= 14; tick += 1) {
      await sendAudioAt(gateway, sendA, a.id, lowNoise[tick % lowNoise.length], clock, start + tick * 20);
    }
  });
  assert.ok(b !== null && b.id > 0);
  const diag = gateway.getUplinkDiagnostics();
  const aDiag = connDiag(gateway, a.id);
  assert.equal(diag.arbitration.mode, 'arbitrated');
  assert.equal(diag.arbitration.selectedConnectionId, a.id, 'the original single-connection incumbent stays selected until a confirmed challenger exists');
  assert.equal(diag.arbitration.switchCount, 1, 'A was selected once (as the unique connection) and never re-elected');
  assert.equal(aDiag.selected, true);
  assert.equal(aDiag.steadyHeld, false, 'a never-steady incumbent is a normal incumbent, not a steady-held filler');
  assert.equal(aDiag.steadySignal, false);
  assert.equal(aDiag.lastVoiceAt, null);
  assert.equal(aDiag.voiceFrames, 0, 'fluctuating RMS 20-34 residue is never voice');
  assert.equal(aDiag.counters.accepted, 15);
  assert.equal(aDiag.counters.forwardedToHost, 15, 'all real frames keep flowing (single incumbent kept until a confirmed challenger)');
  assert.equal(aDiag.counters.droppedByArbitration, 0);
  assert.equal(aDiag.counters.accepted, aDiag.counters.forwardedToHost + aDiag.counters.droppedByMute + aDiag.counters.droppedByArbitration);
  assert.equal(connDiag(gateway, b.id).counters.accepted, 0);
  assert.equal(fake.state.sentAudio.length, 15);
  let maxHostGap = 0;
  for (let i = 1; i < fake.state.sentAudio.length; i += 1) {
    maxHostGap = Math.max(maxHostGap, fake.state.sentAudio[i].at - fake.state.sentAudio[i - 1].at);
  }
  assert.equal(maxHostGap, 20, 'the original incumbent forwarded contiguous 20 ms frames across the second connection opening');
});

/* -------------------------------------------------------------------------- */
/* B. Per-connection mute + global mute layer (H4)                             */
/* -------------------------------------------------------------------------- */

test('per-connection mute: A muting drops only A; B keeps speaking; socket-open muted:false never clears others; state frames carry only own effective/explicit mute', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);
  const aTone = tone(1024, 2000);

  // A speaks and is selected after confirmation.
  for (let i = 0; i < 4; i += 1) sendA.audio(aTone);
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'A voice forwarded');

  // A mutes itself over its own WS.
  a.send({ type: 'mute', muted: true });
  const aMuted = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true, 3000, 'A own muted state');
  assert.equal(aMuted.muted, true);
  assert.equal(aMuted.explicitMuted, true);
  assert.equal(aMuted.globalMuted, false);
  assert.equal(Object.hasOwn(aMuted, 'mutedConnections'), false);
  // B receives a state frame where ITS OWN muted is still false.
  const bObserved = await b.waitFor((frame) => frame.type === 'state' && frame.connectionId === b.id && frame.muted === false, 3000, 'B own unmuted state');
  assert.equal(bObserved.explicitMuted, false);
  assert.equal(bObserved.globalMuted, false);
  assert.equal(Object.hasOwn(bObserved, 'mutedConnections'), false);
  assert.equal(fake.state.muteCalls.length, 0, 'per-connection WS mute never calls the host-wide mute port');
  await waitUntil(async () => (await readMuteState(port)).mutedConnections[String(a.id)] === true, 2000, 'HTTP explicit state query shows A muted');
  const afterAMute = await readMuteState(port);
  assert.equal(afterAMute.globalMuted, false);
  assert.equal(afterAMute.mutedConnections[String(a.id)], true);
  assert.equal(afterAMute.mutedConnections[String(b.id)], false);

  // A's own frames are dropped (counted), never forwarded or counted as arbitration drops.
  const beforeMuted = connDiag(gateway, a.id).counters;
  sendA.audio(tone(1024, 2500));
  await waitUntil(() => connDiag(gateway, a.id).mutedFrames >= 1, 2000, 'A muted frame counted');
  await delay(40);
  assert.equal(fake.state.sentAudio.length, 4, 'muted A frame never reaches the Host');
  let diagA = connDiag(gateway, a.id);
  assert.equal(diagA.muted, true);
  assert.equal(diagA.explicitMuted, true);
  assert.equal(diagA.mutedFrames, 1);
  assert.equal(diagA.counters.droppedByMute, 1);
  assert.equal(diagA.counters.forwardedToHost, beforeMuted.forwardedToHost, 'no host call for a muted frame');
  assert.equal(diagA.voiceActive, false);
  assert.equal(diagA.lastVoiceAt, null);
  assert.equal(gateway.getUplinkDiagnostics().droppedByMute, 1);

  // B is now the only unmuted connection: H1 selects it unconditionally.
  const toneB = tone(1024, 3100);
  sendB.audio(toneB);
  await waitUntil(() => fake.state.sentAudio.length === 5, 2000, 'B forwarded as the unique unmuted source');
  assert.equal(fake.state.sentAudio[4].bytes.equals(toneB), true);
  assert.equal(connDiag(gateway, b.id).selected, true);
  assert.equal(connDiag(gateway, b.id).muted, false);
  assert.equal(connDiag(gateway, a.id).muted, true);
  assert.equal(gateway.getUplinkDiagnostics().arbitration.mode, 'single');

  // B also mutes itself; both muted -> no source, frames dropped by mute.
  b.send({ type: 'mute', muted: true });
  const bMuted = await b.waitFor((frame) => frame.type === 'state' && frame.connectionId === b.id && frame.muted === true, 3000, 'B own muted state');
  assert.equal(bMuted.explicitMuted, true);
  assert.equal(bMuted.globalMuted, false);
  sendB.audio(tone(1024, 3200));
  await waitUntil(() => connDiag(gateway, b.id).mutedFrames >= 1, 2000, 'B muted frame counted');
  await delay(40);
  assert.equal(fake.state.sentAudio.length, 5, 'muted B frame never reaches the Host');
  assert.equal(gateway.getUplinkDiagnostics().arbitration.selectedConnectionId, null);
  assert.equal(gateway.getUplinkDiagnostics().arbitration.mode, 'none');

  // New socket C opens like Android does and immediately announces its local
  // mute state (muted:false): only C is unmuted; explicit A/B mutes survive.
  const c = await connectClient(port);
  assert.equal(c.snapshot.muted, false);
  assert.equal(c.snapshot.explicitMuted, false);
  assert.equal(c.snapshot.globalMuted, false);
  assert.equal(c.snapshot.connectionId, c.id);
  c.send({ type: 'mute', muted: false });
  await delay(80);
  assert.equal(connDiag(gateway, a.id).muted, true, 'socket-open muted:false must not clear A mute');
  assert.equal(connDiag(gateway, b.id).muted, true, 'socket-open muted:false must not clear B mute');
  assert.equal(connDiag(gateway, c.id).muted, false);
  assert.equal(fake.state.muteCalls.length, 0);
  await waitUntil(async () => {
    const map = (await readMuteState(port)).mutedConnections;
    return map[String(a.id)] === true && map[String(b.id)] === true && map[String(c.id)] === false;
  }, 2000, 'HTTP state map A/B muted, C unmuted');

  // C is unique and forwarded. A unmutes itself only: B stays muted, C unmuted.
  const toneC = tone(1024, 3300);
  sendB.audio(tone(1024, 3400)); // still muted -> dropped, not forwarded
  await waitUntil(() => connDiag(gateway, b.id).mutedFrames >= 2, 2000, 'B still muted');
  const sentBeforeC = fake.state.sentAudio.length;
  const sendC = makeSender(c);
  sendC.audio(toneC);
  await waitUntil(() => fake.state.sentAudio.length === sentBeforeC + 1, 2000, 'C unique source forwarded');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(toneC), true);
  a.send({ type: 'mute', muted: false });
  const aUnmuted = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === false, 3000, 'A unmuted');
  assert.equal(aUnmuted.explicitMuted, false);
  assert.equal(aUnmuted.globalMuted, false);
  assert.equal(connDiag(gateway, b.id).muted, true);
  assert.equal(connDiag(gateway, c.id).muted, false);
  await waitUntil(async () => {
    const map = (await readMuteState(port)).mutedConnections;
    return map[String(a.id)] === false && map[String(b.id)] === true && map[String(c.id)] === false;
  }, 2000, 'HTTP state map after A explicit unmute');

  // C explicitly mutes: A becomes unique again and its next frame is forwarded.
  c.send({ type: 'mute', muted: true });
  await c.waitFor((frame) => frame.type === 'state' && frame.connectionId === c.id && frame.muted === true, 3000, 'C muted');
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === a.id, 2000, 'A selected as unique unmuted');
  const toneA2 = tone(1024, 2600);
  sendA.audio(toneA2);
  await waitUntil(() => fake.state.sentAudio.length === sentBeforeC + 2, 2000, 'A unmuted frame forwarded');
  assert.equal(fake.state.sentAudio.at(-1).bytes.equals(toneA2), true);
  // B is still explicitly muted; its tone is still dropped.
  sendB.audio(tone(1024, 3500));
  await waitUntil(() => connDiag(gateway, b.id).mutedFrames >= 3, 2000, 'B still muted after others unmute');
  await delay(30);
  assert.equal(fake.state.sentAudio.length, sentBeforeC + 2);
  assert.equal(gateway.getUplinkDiagnostics().droppedByMute, 4);

  for (const frame of [aMuted, bObserved, bMuted, aUnmuted]) {
    assert.equal(frame.type, 'state');
    assert.equal(frame.state, 'attached');
  }
  assert.equal(c.snapshot.state, 'attached');
  assert.equal(typeof c.snapshot.connectionId, 'number');
  // Bad mute frame is rejected without touching state (C remains explicitly muted).
  c.send({ type: 'mute', muted: 'yes' });
  const error = await c.waitFor((frame) => frame.type === 'error' && frame.code === 'bad-frame', 3000, 'bad mute error');
  assert.equal(error.code, 'bad-frame');
  assert.equal(connDiag(gateway, c.id).muted, true);
  assert.equal(connDiag(gateway, c.id).explicitMuted, true);
});

test('mute hardening: a repeated/idempotent mute frame still gets a fresh tailored state frame back to the sender only, without touching other connections or the global layer', async () => {
  const fake = createFakeHost();
  const { gateway, port } = await startGateway(fake);
  const a = await connectClient(port);
  const b = await connectClient(port);

  // First explicit mute: broadcast state (A gets its own ack, B its own state).
  a.send({ type: 'mute', muted: true });
  const firstAck = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true, 3000, 'first mute ack');
  assert.equal(firstAck.explicitMuted, true);
  await delay(80);
  // Drain the initial broadcast state frames so the idempotent replies below
  // are matched against frames that arrive AFTER the repeated mute frame.
  a.pending.length = 0;
  b.pending.length = 0;
  const aAllBefore = a.all.length;
  const bAllBefore = b.all.length;

  // Repeat the SAME mute value: no state change, but A must still receive one
  // fresh state frame (client pending converges on reconnect re-report).
  a.send({ type: 'mute', muted: true });
  const repeatAck = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true, 3000, 'repeated mute ack');
  assert.equal(repeatAck.explicitMuted, true);
  assert.equal(repeatAck.globalMuted, false);
  assert.equal(repeatAck.state, 'attached');
  assert.equal(a.all.length, aAllBefore + 1, 'exactly one state frame is sent for the repeated mute frame');
  await delay(80);
  a.pending.length = 0;
  b.pending.length = 0;
  assert.equal(b.all.length, bAllBefore, 'idempotent mute ack is tailored to the sender only (no broadcast)');
  assert.equal(connDiag(gateway, a.id).muted, true);
  assert.equal(connDiag(gateway, a.id).explicitMuted, true);
  assert.equal(connDiag(gateway, b.id).muted, false);
  assert.equal(fake.state.muteCalls.length, 0, 'WebSocket mute frames never call the host-wide mute port');

  // Same for an idempotent muted:false on a connection that is already
  // unmuted: ack B only, never clear A's explicit mute or broadcast.
  const bAllBeforeFalse = b.all.length;
  const aAllBeforeFalse = a.all.length;
  b.send({ type: 'mute', muted: false });
  const bAck = await b.waitFor((frame) => frame.type === 'state' && frame.connectionId === b.id && frame.explicitMuted === false, 3000, 'idempotent unmute ack');
  assert.equal(bAck.muted, false);
  assert.equal(b.all.length, bAllBeforeFalse + 1, 'exactly one state frame is sent for the idempotent muted:false');
  await delay(80);
  assert.equal(a.all.length, aAllBeforeFalse, 'idempotent unmute ack is not broadcast to A');
  assert.equal(connDiag(gateway, a.id).muted, true, 'B unmute never clears A explicit mute');
  assert.equal(connDiag(gateway, b.id).muted, false);
  assert.equal(fake.state.muteCalls.length, 0);
  assert.ok(gateway.getUplinkDiagnostics().globalMuted === false, 'global mute layer unchanged');
});

test('H4 global mute layer: new + reconnected sockets inherit it; global unmute never clears explicit per-connection mute; HTTP/diagnostics mirror the same state', async () => {
  const fake = createFakeHost({ withMuteBridge: true });
  const { gateway, port } = await startGateway(fake);
  assert.equal(fake.state.bridge.calls[0], 'register');
  assert.equal(typeof fake.state.bridge.handler, 'function');
  const a = await connectClient(port);
  const b = await connectClient(port);
  const sendA = makeSender(a);
  const sendB = makeSender(b);

  // A speaks (confirmed) and is selected before muting.
  for (let i = 0; i < 4; i += 1) sendA.audio(tone(1024, 2000));
  await waitUntil(() => fake.state.sentAudio.length === 4, 2000, 'A selected');
  a.pending.length = 0;
  b.pending.length = 0;

  // A explicitly mutes itself over WS; B remains unmuted.
  a.send({ type: 'mute', muted: true });
  await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true && frame.explicitMuted === true, 3000, 'A explicit mute');
  b.pending.length = 0;

  // HTTP /control/mute sets the GLOBAL layer: both are effectively muted.
  const muted = await fetch(`http://127.0.0.1:${port}/control/mute`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ muted: true }),
  });
  assert.equal(muted.status, 200);
  assert.deepEqual(await muted.json(), { ok: true, muted: true, scope: 'all' });
  assert.deepEqual(fake.state.muteCalls, [true]);
  const aGlobal = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.muted === true && frame.globalMuted === true, 3000, 'A globally muted');
  assert.equal(aGlobal.explicitMuted, true, 'global mute did not erase A explicit mute');
  const bGlobal = await b.waitFor((frame) => frame.type === 'state' && frame.connectionId === b.id && frame.muted === true && frame.globalMuted === true, 3000, 'B globally muted');
  assert.equal(bGlobal.explicitMuted, false);
  assert.equal(Object.hasOwn(bGlobal, 'mutedConnections'), false);
  assert.equal(connDiag(gateway, a.id).muted, true);
  assert.equal(connDiag(gateway, a.id).explicitMuted, true);
  assert.equal(connDiag(gateway, b.id).muted, true);
  assert.equal(connDiag(gateway, b.id).explicitMuted, false);
  let diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.globalMuted, true);
  assert.equal(diag.arbitration.globalMuted, true);
  assert.deepEqual(diag.mutedConnections, { [String(a.id)]: true, [String(b.id)]: true });
  let status = await readMuteState(port);
  assert.equal(status.globalMuted, true);
  assert.deepEqual(status.mutedConnections, { [String(a.id)]: true, [String(b.id)]: true });

  // Both directions are dropped while globally muted, including a NEW socket C
  // that opens after the legacy global mute (H4 inheritance, not unmuted).
  sendA.audio(tone(1024, 2400));
  sendB.audio(tone(1024, 2400));
  await waitUntil(() => connDiag(gateway, a.id).mutedFrames >= 1 && connDiag(gateway, b.id).mutedFrames >= 1, 2000, 'global mute drops both');
  const c = await connectClient(port);
  assert.equal(c.snapshot.muted, true, 'new connection inherits global mute layer');
  assert.equal(c.snapshot.globalMuted, true);
  assert.equal(c.snapshot.explicitMuted, false, 'inheritance is via the global layer, not a fake explicit mute');
  const sendC = makeSender(c);
  sendC.audio(tone(1024, 40)); // quiet too: still dropped by the global layer
  await waitUntil(() => connDiag(gateway, c.id).mutedFrames >= 1, 2000, 'new connection inherited mute drops its uplink');
  assert.equal(gateway.getUplinkDiagnostics().droppedByMute >= 1, true);
  assert.equal(fake.state.sentAudio.length, 4, 'frames during global mute never reach the Host');

  // Reconnect: a replacement socket D also inherits the still-active global mute.
  c.close();
  await waitUntil(() => !gateway.getUplinkDiagnostics().connections.some((entry) => entry.id === c.id && entry.open), 2000, 'C closed');
  const d = await connectClient(port);
  assert.equal(d.snapshot.muted, true, 'reconnected socket inherits global mute');
  assert.equal(d.snapshot.globalMuted, true);
  assert.equal(d.snapshot.explicitMuted, false);
  const sendD = makeSender(d);
  sendD.audio(tone(1024, 2500));
  await waitUntil(() => connDiag(gateway, d.id).mutedFrames >= 1, 2000, 'reconnected socket frame dropped by inherited global mute');
  assert.equal(fake.state.sentAudio.length, 4);
  d.pending.length = 0;

  // The RPC/manager bridge clears ONLY the global layer. A's explicit mute
  // MUST survive; B and D become unmuted.
  fake.state.bridge.handler(false);
  fake.host.__emitState('attached');
  const aAfterGlobalUnmute = await a.waitFor((frame) => frame.type === 'state' && frame.connectionId === a.id && frame.globalMuted === false, 3000, 'A global layer cleared');
  assert.equal(aAfterGlobalUnmute.muted, true, 'explicit A mute survives global unmute');
  assert.equal(aAfterGlobalUnmute.explicitMuted, true);
  const bUnmuted = await b.waitFor((frame) => frame.type === 'state' && frame.connectionId === b.id && frame.muted === false && frame.globalMuted === false, 3000, 'B globally unmuted');
  assert.equal(bUnmuted.explicitMuted, false);
  const dUnmuted = await d.waitFor((frame) => frame.type === 'state' && frame.connectionId === d.id && frame.muted === false && frame.globalMuted === false, 3000, 'D globally unmuted');
  assert.equal(dUnmuted.explicitMuted, false);
  diag = gateway.getUplinkDiagnostics();
  assert.equal(diag.globalMuted, false);
  assert.equal(connDiag(gateway, a.id).muted, true, 'A still muted after global unmute');
  assert.equal(connDiag(gateway, a.id).explicitMuted, true);
  assert.equal(connDiag(gateway, b.id).muted, false);
  assert.equal(connDiag(gateway, d.id).muted, false);
  status = await readMuteState(port);
  assert.equal(status.globalMuted, false);
  assert.equal(status.mutedConnections[String(a.id)], true);
  assert.equal(status.mutedConnections[String(b.id)], false);
  assert.equal(status.mutedConnections[String(d.id)], false);

  // A's frames are still dropped (explicit), B/D are unmuted. Close D so B is
  // the unique unmuted source and its real frame reaches the Host again.
  sendA.audio(tone(1024, 2600));
  await waitUntil(() => connDiag(gateway, a.id).mutedFrames >= 2, 2000, 'explicit A still dropped after global unmute');
  d.close();
  await waitUntil(() => gateway.getStats().connections === 2, 2000, 'D closed');
  await waitUntil(() => gateway.getUplinkDiagnostics().arbitration.selectedConnectionId === b.id, 2000, 'B unique unmuted source');
  const toneB = tone(1024, 2700);
  sendB.audio(toneB);
  await waitUntil(() => fake.state.sentAudio.length === 5, 2000, 'B forwarded after global unmute');
  assert.equal(fake.state.sentAudio[4].bytes.equals(toneB), true);
  assert.equal(gateway.getUplinkDiagnostics().droppedByMute, 5);
  assert.equal(fake.state.sentAudio.some((entry) => entry.bytes.equals(tone(1024, 2400))), false, 'globally-muted frames were never forwarded');
  assert.ok(fake.state.muteReports.length >= 3, 'gateway reports mute summary to the Host for RPC state mirroring');

  await gateway.dispose();
  assert.equal(fake.state.bridge.handler, null, 'gateway dispose unregisters the global mute bridge');
  assert.equal(fake.state.bridge.calls.at(-1), 'unregister');
});

/* -------------------------------------------------------------------------- */
/* C. Android AEC/SCO client-diagnostics whitelist                            */
/* -------------------------------------------------------------------------- */

test('client-diagnostics: capture AEC/SCO integer fields and ASCII lastRebuildReason are kept; invalid values drop only their own field', async () => {
  const fake = createFakeHost();
  const { port } = await startGateway(fake);
  const client = await connectClient(port);

  const base = {
    type: 'client-diagnostics',
    schema: 'moss-concertante/client-diagnostics/v1',
    v: 1,
    final: false,
    at: 1700000000000,
    uptimeMs: 5000,
    uplink: { capturedFrames: 120, sentOk: 120, lastSeq: 119 },
  };
  const validCapture = {
    phase: 'LIVE',
    active: true,
    overrunCount: -1,
    framesProduced: 240,
    // AEC / capture route evidence (fix-aec-sco contract v1.1)
    source: 7,
    routedDeviceType: 7,
    routedDeviceId: -1,
    audioMode: 3,
    aecAvailable: 1,
    aecRequested: 1,
    aecEnabled: 1,
    aecSessionId: -1,
    playbackUsage: 2,
    playbackContentType: 1,
    outputSampleRate: 48000,
    scoBandwidth: 1,
    lastRebuildReason: 'route src=6/16000->src=7/16000',
    unknownExtra: 'silently ignored',
  };
  client.send({ ...base, capture: validCapture });
  const report = await waitUntil(() => fake.state.diagReports[0], 2000, 'first client-diagnostics report');
  assert.equal(report.capture.phase, 'LIVE');
  assert.equal(report.capture.active, true);
  for (const key of [
    'source', 'routedDeviceType', 'routedDeviceId', 'audioMode',
    'aecAvailable', 'aecRequested', 'aecEnabled', 'aecSessionId',
    'playbackUsage', 'playbackContentType', 'outputSampleRate', 'scoBandwidth',
  ]) {
    assert.equal(report.capture[key], validCapture[key], `capture.${key} is preserved`);
  }
  assert.equal(report.capture.lastRebuildReason, 'route src=6/16000->src=7/16000');
  assert.equal(Object.hasOwn(report.capture, 'unknownExtra'), false);
  assert.equal(report.uplink.capturedFrames, 120);

  // Invalid AEC/SCO fields drop ONLY themselves; the rest of the frame survives.
  client.send({
    ...base,
    capture: {
      phase: 'LIVE',
      active: false,
      source: 6,
      audioMode: -2, // below the allowed -1 floor -> dropped
      routedDeviceType: -1, // valid -1
      aecEnabled: 8, // still a safe integer >= 0 -> kept as reported (0/1 is a client convention)
      scoBandwidth: -1, // valid -1
      outputSampleRate: -5, // negative -> dropped
      lastRebuildReason: 'read-error(-6) src=7/16000->src=7/48000',
    },
  });
  const second = await waitUntil(() => fake.state.diagReports[1], 2000, 'second report');
  assert.equal(second.capture.phase, 'LIVE');
  assert.equal(second.capture.source, 6);
  assert.equal(second.capture.routedDeviceType, -1);
  assert.equal(second.capture.scoBandwidth, -1);
  assert.equal(second.capture.aecEnabled, 8);
  assert.equal(Object.hasOwn(second.capture, 'audioMode'), false);
  assert.equal(Object.hasOwn(second.capture, 'outputSampleRate'), false);
  assert.equal(second.capture.lastRebuildReason, 'read-error(-6) src=7/16000->src=7/48000');

  // Overlong or non-ASCII lastRebuildReason drops only that one string field.
  client.send({ ...base, capture: { phase: 'STOPPED', active: false, source: 7, lastRebuildReason: 'x'.repeat(97) } });
  const third = await waitUntil(() => fake.state.diagReports[2], 2000, 'third report');
  assert.equal(third.capture.phase, 'STOPPED');
  assert.equal(third.capture.source, 7);
  assert.equal(Object.hasOwn(third.capture, 'lastRebuildReason'), false);

  client.send({ ...base, capture: { phase: 'STOPPED', active: false, source: 7, lastRebuildReason: '重建原因' } });
  const fourth = await waitUntil(() => fake.state.diagReports[3], 2000, 'fourth report');
  assert.equal(fourth.capture.source, 7);
  assert.equal(Object.hasOwn(fourth.capture, 'lastRebuildReason'), false);

  // An empty string is the documented "no rebuild yet" value and is kept.
  client.send({ ...base, capture: { phase: 'IDLE', active: false, lastRebuildReason: '' } });
  const fifth = await waitUntil(() => fake.state.diagReports[4], 2000, 'fifth report');
  assert.equal(fifth.capture.lastRebuildReason, '');
  assert.equal(client.all.some((frame) => frame.type === 'error'), false, 'invalid optional diagnostics fields never produce bad-frame');
});

/* -------------------------------------------------------------------------- */
/* E. Regression: warm-up residue must not steal the uplink source            */
/* -------------------------------------------------------------------------- */

test('warm-up residue regression (real gateway + ticket PC): cold-start PC 32 ms RMS41 residue then RMS18 residue never wins the initial source; ZERO PC frames reach MOSS; phone dynamic speech is the single selection (switchCount 1)', async () => {
  const fake = createFakeHost();
  const tickets = new AudioTicketStore();
  const { gateway, port } = await startGateway(fake, { tickets });
  const phone = await connectClient(port);
  const grant = tickets.issue();
  const pc = await connectClient(port, { ticket: grant.ticket });
  const sendPc = makeSender(pc);
  const sendPhone = makeSender(phone);
  const PC_HIGH = tone(1024, 41); // 32 ms startup residue above the 36 RMS floor
  const PC_LOW = tone(1024, 18); // 32 ms floor-ish residue below the floor
  const PHONE_SIL = tone(640, 8); // 20 ms below-floor lead-in
  const PHONE_CYCLE = [48, 38, 50, 36, 46, 40].map((amplitude) => tone(640, amplitude)); // mean ~43, CV ~0.12
  let pcHighLeft = 25;
  let phoneSpeechIndex = 0;
  await withScriptedClock(async (clock) => {
    for (let t = 0; t <= 3000; t += 20) {
      // PC (ticket, mic hardware off): one 32 ms frame every ~60 ms.
      if (t % 60 === 0) {
        const frame = pcHighLeft > 0 ? PC_HIGH : PC_LOW;
        if (pcHighLeft > 0) pcHighLeft -= 1;
        await sendAudioAt(gateway, sendPc, pc.id, frame, clock, t);
      }
      // Phone: below-floor lead-in until t=120, then quiet dynamic speech every 20 ms.
      const frame = t < 120 ? PHONE_SIL : PHONE_CYCLE[phoneSpeechIndex++ % PHONE_CYCLE.length];
      await sendAudioAt(gateway, sendPhone, phone.id, frame, clock, t);
    }
    assert.equal(pcHighLeft, 0);
    const diag = gateway.getUplinkDiagnostics();
    const pcDiag = connDiag(gateway, pc.id);
    const phoneDiag = connDiag(gateway, phone.id);
    assert.equal(diag.arbitration.selectedConnectionId, phone.id, 'the phone is the selected source');
    assert.equal(diag.arbitration.switchCount, 1, 'only the phone was ever selected; the PC residue never was');
    assert.equal(phoneDiag.selected, true);
    assert.equal(pcDiag.selected, false);
    assert.equal(pcDiag.steadyHeld, false);
    assert.equal(pcDiag.counters.forwardedToHost, 0, 'no PC residue frame was ever forwarded to the Host');
    assert.equal(pcDiag.counters.host.accepted, 0, 'the Host accepted zero PC frames');
    assert.equal(pcDiag.voiceFrames, 0, 'steady warm-up residue is not counted in voiceFrames (leading ambiguous frames rolled back)');
    assert.equal(pcDiag.lastVoiceAt, null);
    assert.equal(pcDiag.speechRms, null);
    assert.equal(pcDiag.dynamicSpeechEver, false);
    assert.equal(pcDiag.lastVoiceClass, 'noise');
    assert.equal(fake.state.sentAudio.length, phoneDiag.counters.forwardedToHost);
    assert.equal(fake.state.sentAudio.every((entry) => entry.bytes.length === 640), true, 'MOSS only receives real phone frames (never a 1024-byte PC residue frame)');
    assert.equal(fake.state.sentAudio.some((entry) => entry.bytes.equals(PC_HIGH) || entry.bytes.equals(PC_LOW)), false, 'no PC residue frame entered MOSS');
    assert.equal(diag.host.accepted, phoneDiag.counters.forwardedToHost);
    assert.equal(diag.host.accepted, fake.state.sentAudio.length);
    // F: bounded per-call arbitration events (numeric/enums only) explain the decision.
    assert.equal(Array.isArray(diag.arbitrationEvents), true);
    assert.equal(diag.arbitrationEvents.length, 1, 'only one selection decision happened');
    const event = diag.arbitrationEvents[0];
    assert.equal(event.reason, 'initial');
    assert.equal(event.from, null);
    assert.equal(event.to, phone.id);
    assert.equal(event.to === pc.id, false);
    assert.equal(event.challengeFrames, 6);
    assert.equal(event.challengeAudioMs, 120);
    assert.equal(typeof event.meanRms, 'number');
    assert.equal(event.incumbentLastVoiceAt, null);
    assert.equal(event.incumbentSteady, false);
    assert.equal(typeof event.at, 'number');
    // F: opening voice summaries (numbers/timestamps only; no audio/device/token).
    const pcSummary = pcDiag.voiceSummary;
    assert.equal(pcSummary.windowMs, 2000);
    assert.equal(pcSummary.firstFrameAt, 0);
    assert.equal(pcSummary.firstVoiceAt, null);
    assert.equal(pcSummary.voiceFrames, 0);
    assert.equal(pcSummary.dynamicSpeechEver, false);
    assert.ok(pcSummary.frames > 0 && pcSummary.frames <= 60);
    assert.equal(pcSummary.rmsMin, 18);
    assert.equal(pcSummary.rmsMax, 41);
    assert.ok(pcSummary.rmsMean > 18 && pcSummary.rmsMean < 41);
    assert.ok(pcSummary.rmsCv > 0.1, 'mixed 41/18 residue over the opening 2 s is exposed numerically');
    const phoneSummary = phoneDiag.voiceSummary;
    assert.equal(phoneSummary.windowMs, 2000);
    assert.equal(phoneSummary.firstFrameAt, 0);
    assert.equal(phoneSummary.firstVoiceAt, 120);
    assert.equal(phoneSummary.frames, 60);
    assert.equal(phoneSummary.dynamicSpeechEver, true);
    assert.ok(phoneSummary.voiceFrames > 0 && phoneSummary.voiceFrames <= 60);
    assert.equal(phoneSummary.steadyEverSetAt, null);
    assert.equal(phoneSummary.steadySetCount, 0);
    assert.equal(phoneSummary.steadyClearCount, 0);
    const serializedEvents = JSON.stringify(diag.arbitrationEvents);
    const serializedSummary = JSON.stringify([pcSummary, phoneSummary]);
    for (const forbidden of [TOKEN, grant.ticket, 'device', 'token', 'pcm', 'base64']) {
      assert.equal(serializedEvents.toLowerCase().includes(forbidden.toLowerCase()), false, `arbitrationEvents must not contain ${forbidden}`);
      assert.equal(serializedSummary.toLowerCase().includes(forbidden.toLowerCase()), false, `voiceSummary must not contain ${forbidden}`);
    }
  });
});

test('single-incumbent protection (C): phone already selected as the only unmuted connection with NO voice yet stays selected when PC (ticket) joins; its silence forwards, PC residue is never selected, and phone is not re-elected when its voice arrives', async () => {
  const fake = createFakeHost();
  const tickets = new AudioTicketStore();
  const { gateway, port } = await startGateway(fake, { tickets });
  const phone = await connectClient(port);
  const sendPhone = makeSender(phone);
  const zero = silence(640); // 20 ms
  await withScriptedClock(async (clock) => {
    // H1: sole unmuted connection is selected unconditionally before any voice.
    await sendAudioAt(gateway, sendPhone, phone.id, zero, clock, 0);
    await sendAudioAt(gateway, sendPhone, phone.id, zero, clock, 20);
    let diag = gateway.getUplinkDiagnostics();
    assert.equal(diag.arbitration.mode, 'single');
    assert.equal(diag.arbitration.selectedConnectionId, phone.id);
    assert.equal(diag.arbitration.switchCount, 1);
    assert.equal(connDiag(gateway, phone.id).lastVoiceAt, null, 'phone has produced no voice evidence yet');
    assert.equal(connDiag(gateway, phone.id).voiceFrames, 0);
    assert.equal(connDiag(gateway, phone.id).counters.forwardedToHost, 2);
    // PC joins (ticket, unmuted, sends nothing yet).
    const grant = tickets.issue();
    const pc = await connectClient(port, { ticket: grant.ticket });
    await waitUntilReal(() => gateway.getUplinkDiagnostics().arbitration.unmutedConnections === 2, 3000, 'two unmuted connections');
    diag = gateway.getUplinkDiagnostics();
    assert.equal(diag.arbitration.mode, 'arbitrated');
    assert.equal(diag.arbitration.selectedConnectionId, phone.id, 'the original single-connection incumbent stays selected (no re-election because lastVoiceAt===null)');
    assert.equal(connDiag(gateway, phone.id).selected, true);
    assert.equal(connDiag(gateway, pc.id).selected, false);
    assert.equal(diag.arbitration.switchCount, 1);
    // PC tries to steal with dense stationary residue (32 ms RMS41 every 20 ms here).
    const sendPc = makeSender(pc);
    const pcResidue = tone(1024, 41);
    for (let i = 0; i < 12; i += 1) {
      await sendAudioAt(gateway, sendPc, pc.id, pcResidue, clock, 40 + i * 20);
    }
    diag = gateway.getUplinkDiagnostics();
    assert.equal(diag.arbitration.selectedConnectionId, phone.id, 'PC stationary warm-up residue cannot replace the protected incumbent');
    assert.equal(diag.arbitration.switchCount, 1);
    assert.equal(connDiag(gateway, phone.id).selected, true);
    assert.equal(connDiag(gateway, pc.id).selected, false);
    assert.equal(connDiag(gateway, pc.id).counters.forwardedToHost, 0);
    assert.equal(connDiag(gateway, pc.id).voiceFrames, 0);
    assert.equal(connDiag(gateway, phone.id).counters.forwardedToHost, 2);
    // Phone now speaks dynamic quiet speech while it is already the incumbent:
    // every frame is forwarded live and no re-selection/switch occurs.
    const speech = Array.from({ length: 12 }, (_, i) => tone(640, QUIET_SPEECH_CV[i % QUIET_SPEECH_CV.length]));
    for (let i = 0; i < speech.length; i += 1) {
      await sendAudioAt(gateway, sendPhone, phone.id, speech[i], clock, 300 + i * 20);
    }
    diag = gateway.getUplinkDiagnostics();
    const phoneDiag = connDiag(gateway, phone.id);
    assert.equal(diag.arbitration.selectedConnectionId, phone.id);
    assert.equal(diag.arbitration.switchCount, 1, 'phone stayed the same incumbent; its own voice never re-elects it');
    assert.equal(phoneDiag.selected, true);
    assert.equal(phoneDiag.dynamicSpeechEver, true);
    assert.equal(phoneDiag.voiceFrames, 12);
    assert.equal(phoneDiag.counters.accepted, 14);
    assert.equal(phoneDiag.counters.forwardedToHost, 14);
    assert.equal(phoneDiag.counters.droppedByArbitration, 0);
    assert.equal(fake.state.sentAudio.length, 14);
    assert.equal(
      fake.state.sentAudio.slice(2).every((entry, index) => entry.bytes.equals(speech[index])),
      true,
      'phone speech is forwarded live in order with no preroll replay/switch',
    );
    assert.equal(diag.arbitrationEvents.length, 1, 'joining/noise never created a selection event; only the initial single-auto selection exists');
    assert.equal(diag.arbitrationEvents[0].reason, 'single-auto');
    assert.equal(diag.arbitrationEvents[0].to, phone.id);
  });
});
