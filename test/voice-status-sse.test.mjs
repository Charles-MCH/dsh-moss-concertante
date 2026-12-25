// Owner-only voice activity SSE route + in-process Cordis facade tests.
// Uses the real plugin entry (`index.apply`) with a fake ctx whose
// `connection.fetch.register` captures the route, then reads Response.body as
// a stream. No MOSS connection is needed: mute changes through the public
// manager API are published as voice-activity deltas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createMockDsh, delay } from './helpers/mock-dsh.mjs';

const indexMod = await import('../src/index.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_SETTINGS } = await import('../src/types.ts');
const { VoiceActivityStreamSet, formatVoiceActivityFrame, VOICE_EVENTS_PATH, VOICE_EVENTS_HEADERS } = await import('../src/voice-activity-sse.ts');
const { deriveVoicePhase } = await import('../src/voice-activity.ts');

const API_KEY = 'sk-test-voice-sse-123456';
const SERVICE_KEY = 'mossConcertanteVoice';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function createSseCtx(dsh, logger, opts = {}) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const rpcHandlers = new Map();
  const fetchRoutes = new Map();
  const provided = new Map();
  const effects = [];
  const hooks = { onRemoveRoute: null };
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) {
        return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined;
      },
      async set(ref, value) { credentials.set(String(ref), value); },
      async unset(ref) { credentials.delete(String(ref)); },
      async describe(ref) {
        return credentials.has(String(ref))
          ? { configured: true, source: 'file', writable: true, masked: '••••' }
          : { configured: false, writable: true };
      },
    },
    connection: {
      rpc: {
        handle(channel, handler) {
          rpcHandlers.set(channel, handler);
          return () => { rpcHandlers.delete(channel); };
        },
      },
    },
    logger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) {
      const disposer = fn();
      effects.push(disposer);
      return () => {};
    },
    fiber: {},
  };
  if (opts.withFetch !== false) {
    ctx.connection.fetch = {
      register(route) {
        fetchRoutes.set(route.path, route);
        return async () => {
          if (typeof hooks.onRemoveRoute === 'function') hooks.onRemoveRoute();
          if (opts.removeRouteThrows === true) throw new Error('removeRoute failed');
          fetchRoutes.delete(route.path);
        };
      },
    };
  }
  if (opts.withProvide !== false) {
    ctx.provide = (name, value) => {
      provided.set(name, value);
      return () => { provided.delete(name); };
    };
  }
  return {
    ctx,
    rpcHandlers,
    fetchRoutes,
    provided,
    effects,
    hooks,
    async disposeEffects() {
      for (const disposer of effects.slice().reverse()) {
        if (typeof disposer === 'function') await disposer();
      }
    },
  };
}

async function setupApply(t, opts = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-voice-sse-'));
  const port = await getFreePort();
  const prep = new JsonStore({ dataDir: dir });
  await prep.saveSettings({
    ...DEFAULT_SETTINGS,
    allowedSessionIds: [],
    gateway: { port, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
  });
  await prep.dispose();
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logs = { debug: [], info: [], warn: [], error: [] };
  const logger = {
    debug: (...args) => logs.debug.push(args),
    info: (...args) => logs.info.push(args),
    warn: (...args) => logs.warn.push(args),
    error: (...args) => logs.error.push(args),
  };
  const fake = createSseCtx(dsh, logger, opts);
  const manager = indexMod.apply(fake.ctx, { dataDir: dir });
  await manager.ensureReady();
  t.after(async () => {
    try { await fake.disposeEffects(); } catch { /* ignore */ }
    try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { dir, manager, fake, logs, logger };
}

function installTimerSpy() {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals = [];
  const cleared = [];
  let capture = false;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (capture) {
      capture = false;
      const handle = { voiceHeartbeat: true, fn, ms };
      intervals.push(handle);
      return handle;
    }
    return realSetInterval(fn, ms, ...args);
  };
  globalThis.clearInterval = (handle) => {
    if (handle && handle.voiceHeartbeat) {
      cleared.push(handle);
      return;
    }
    realClearInterval(handle);
  };
  return {
    intervals,
    cleared,
    open(route, init = {}) {
      capture = true;
      let result;
      try {
        result = route.fetch(new Request(`http://x${VOICE_EVENTS_PATH}`, { method: 'GET', ...init }));
      } finally {
        capture = false;
      }
      return Promise.resolve(result);
    },
    restore() {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

function parseSseFrame(text) {
  assert.ok(text.startsWith('event: voice\n'), `frame should start with "event: voice": ${JSON.stringify(text.slice(0, 48))}`);
  assert.ok(text.endsWith('\n\n'), 'frame ends with a blank line');
  const lines = text.split('\n');
  const idLine = lines.find((line) => line.startsWith('id: '));
  const dataLine = lines.find((line) => line.startsWith('data: '));
  assert.ok(idLine, 'frame has an id: line');
  assert.ok(dataLine, 'frame has a data: line');
  const id = Number(idLine.slice('id: '.length));
  const data = JSON.parse(dataLine.slice('data: '.length));
  assert.equal(id, data.seq, 'SSE id equals the event seq');
  return { id, data, text };
}

async function readFrame(reader, decoder) {
  const { value, done } = await reader.read();
  assert.equal(done, false, 'expected another SSE frame');
  return parseSseFrame(decoder.decode(value));
}

test('index.apply registers owner-only SSE GET /api/moss-concertante/events + ctx.provide(mossConcertanteVoice); first frame snapshot, delta with id:, 15 s heartbeat, abort & cancel cleanup, no replay', async (t) => {
  const s = await setupApply(t);
  const { manager, fake } = s;
  const route = fake.fetchRoutes.get(VOICE_EVENTS_PATH);
  assert.ok(route, 'fetch route was registered');
  assert.deepEqual(route.methods, ['GET']);
  assert.equal(route.requestBody, 'buffered');
  assert.equal(typeof route.fetch, 'function');
  assert.equal(VOICE_EVENTS_PATH, '/api/moss-concertante/events');

  // In-process facade: a real Cordis service registration through ctx.provide.
  const facade = fake.provided.get(SERVICE_KEY);
  assert.ok(facade, 'mossConcertanteVoice service was provided');
  assert.equal(typeof facade.onVoiceActivity, 'function');
  assert.equal(typeof facade.getSnapshot, 'function');
  assert.equal(facade.getSnapshot().type, 'snapshot');
  assert.equal(facade.getSnapshot().seq, manager.getVoiceActivitySnapshot().seq);
  const facadeEvents = [];
  const offFacade = facade.onVoiceActivity((event) => facadeEvents.push(event));
  manager.setMuted(true);
  assert.equal(facadeEvents.length, 1);
  assert.deepEqual(facadeEvents[0].delta, { event: 'mute', muted: true });
  manager.setMuted(false);
  assert.equal(facadeEvents.length, 2);
  offFacade();
  manager.setMuted(true);
  assert.equal(facadeEvents.length, 2, 'facade unsubscribe stops delivery');
  manager.setMuted(false);

  const baseListeners = manager.voiceActivity.listenerCount();
  assert.equal(baseListeners, 0, 'no external tracker subscribers yet (manager observers feed the tracker directly)');

  const spy = installTimerSpy();
  t.after(() => spy.restore());

  const decoder = new TextDecoder();
  const ac = new AbortController();
  const response = await spy.open(route, { signal: ac.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(response.headers.get('connection'), 'keep-alive');
  assert.equal(response.headers.get('content-length'), null, 'no Content-Length on a streamed SSE response');
  assert.equal(spy.intervals.length, 1, 'one heartbeat interval per connection');
  assert.equal(spy.intervals[0].ms, 15_000);
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners + 1);
  assert.ok(response.body, 'response has a streaming body');

  const reader = response.body.getReader();
  const first = await readFrame(reader, decoder);
  assert.equal(first.data.v, 1);
  assert.equal(first.data.type, 'snapshot');
  assert.equal(first.data.delta, null);
  assert.equal(first.data.reason, 'snapshot');
  assert.equal(first.data.phase, 'idle');
  assert.equal(first.id, first.data.seq);
  assert.equal(first.data.seq, manager.getVoiceActivitySnapshot().seq);

  manager.setMuted(true);
  const second = await readFrame(reader, decoder);
  assert.equal(second.data.type, 'delta');
  assert.deepEqual(second.data.delta, { event: 'mute', muted: true });
  assert.equal(second.data.muted, true);
  assert.ok(second.id > first.id, 'delta id is greater than the snapshot seq');
  assert.equal(second.data.prevPhase, null);
  assert.equal(second.data.phase, 'idle');
  assert.ok(second.text.includes(`\nid: ${second.data.seq}\ndata: `));

  // Heartbeat: fire the captured 15 s interval callback while a read is pending.
  const pendingHeartbeat = reader.read();
  spy.intervals[0].fn();
  const beat = await pendingHeartbeat;
  assert.equal(beat.done, false);
  assert.equal(decoder.decode(beat.value), ': ping\n\n');
  assert.equal(spy.cleared.length, 0);

  // Abort: cancel subscription, clear heartbeat, close the controller.
  ac.abort();
  await delay(0);
  assert.equal(spy.cleared.includes(spy.intervals[0]), true, 'heartbeat interval cleared on abort');
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners, 'SSE subscription removed on abort');
  const ended = await reader.read();
  assert.equal(ended.done, true, 'controller closed on abort');
  manager.setMuted(false);
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners, 'later events do not re-subscribe');

  // A second connection: first frame is a fresh snapshot even with Last-Event-ID
  // (no history replay); ReadableStream.cancel() also cleans up.
  const ac2 = new AbortController();
  const response2 = await spy.open(route, {
    signal: ac2.signal,
    headers: { 'last-event-id': '999999', accept: 'text/event-stream' },
  });
  assert.equal(response2.status, 200);
  assert.equal(spy.intervals.length, 2);
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners + 1);
  const reader2 = response2.body.getReader();
  const replay = await readFrame(reader2, decoder);
  assert.equal(replay.data.type, 'snapshot', 'no history replay: the first frame is always a snapshot');
  assert.equal(replay.data.seq, manager.getVoiceActivitySnapshot().seq);
  await reader2.cancel();
  await delay(0);
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners, 'SSE subscription removed on ReadableStream.cancel()');
  assert.equal(spy.cleared.includes(spy.intervals[1]), true, 'heartbeat interval cleared on cancel');

  // Existing ctx.effect wiring: two effects (manager dispose + RPC removal); the
  // route removal and all SSE closes are hooked into the existing dispose effect.
  assert.equal(fake.effects.length, 2);
  await fake.disposeEffects();
  assert.equal(fake.fetchRoutes.size, 0, 'route removed on unload');
  assert.equal(fake.provided.size, 0, 'in-process service withdrawn on unload');
  assert.equal(fake.rpcHandlers.size, 0, 'existing RPC removal still works');
});

test('owner-only SSE slow consumer: publisher never blocks, bounded queue drops oldest and resyncs with a fresh snapshot before the next delta', async (t) => {
  const s = await setupApply(t);
  const { manager, fake } = s;
  const route = fake.fetchRoutes.get(VOICE_EVENTS_PATH);
  const spy = installTimerSpy();
  t.after(() => spy.restore());
  const baseListeners = manager.voiceActivity.listenerCount();
  const decoder = new TextDecoder();
  const response = await spy.open(route);
  const reader = response.body.getReader();
  const initial = await readFrame(reader, decoder);
  assert.equal(initial.data.type, 'snapshot');
  const baseSeq = manager.getVoiceActivitySnapshot().seq;

  // No consumer reads while 161 state changes are published. If the publisher
  // awaited the consumer this would never return; it only appends to a bounded
  // queue and returns synchronously.
  const startedAt = performance.now();
  for (let i = 0; i < 160; i += 1) manager.setMuted(i % 2 === 0);
  manager.setMuted(true);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `publishing 161 events with a stalled consumer took ${elapsedMs} ms`);
  assert.equal(manager.getVoiceActivitySnapshot().muted, true);
  assert.equal(manager.getVoiceActivitySnapshot().seq, baseSeq + 161, 'every change was accepted by the tracker');
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners + 1, 'consumer stall does not change subscriptions (the one SSE subscriber stays)');

  // The queue is bounded: the consumer must NOT have to read 161 delta frames.
  // At most one delta could already sit in the ReadableStream's HWM=1 slot;
  // the next frame is then a fresh snapshot that supersedes the backlog.
  let beforeSnapshot = 0;
  let frame = await readFrame(reader, decoder);
  while (frame.data.type !== 'snapshot' && beforeSnapshot < 3) {
    beforeSnapshot += 1;
    frame = await readFrame(reader, decoder);
  }
  assert.equal(frame.data.type, 'snapshot', 'overflow is followed by a fresh snapshot');
  assert.ok(beforeSnapshot <= 1, `at most the already-pulled delta precedes the snapshot (saw ${beforeSnapshot})`);
  assert.equal(frame.data.seq, manager.getVoiceActivitySnapshot().seq, 'snapshot carries the latest seq');
  assert.equal(frame.data.muted, true, 'snapshot carries the latest state (not a stale delta)');
  assert.equal(frame.data.delta, null);
  assert.equal(frame.data.type, 'snapshot');
  assert.equal(frame.id, frame.data.seq);

  // Deltas after the snapshot continue normally and are newer than it.
  manager.setMuted(false);
  const next = await readFrame(reader, decoder);
  assert.equal(next.data.type, 'delta');
  assert.deepEqual(next.data.delta, { event: 'mute', muted: false });
  assert.ok(next.data.seq > frame.data.seq);

  await reader.cancel();
  await delay(0);
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners, 'cancel unsubscribed the stalled consumer');
});

test('voice-activity SSE transport: bounded per-connection queue, pull backpressure, heartbeat, abort/cancel cleanup (direct VoiceActivityStreamSet)', async () => {
  // Fake source with an authoritative snapshot + manual delta emission.
  let seq = 0;
  let muted = false;
  const listeners = new Set();
  const snapshot = () => ({
    v: 1, seq, at: 42, type: 'snapshot', phase: 'idle', prevPhase: null, reason: 'snapshot', since: 0,
    callState: 'idle', callEpoch: 0, callId: null, recoverable: false, standby: false, muted,
    listening: false, thinking: false, speaking: false, toolActive: 0,
    pending: { interactions: 0, approvals: 0, questions: 0, credentials: 0 },
    run: null, playback: null, lastError: null, delta: null,
  });
  const source = {
    onVoiceActivity(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getVoiceActivitySnapshot: snapshot,
  };
  const emitMute = (next) => {
    muted = next;
    seq += 1;
    const event = { ...snapshot(), type: 'delta', seq, reason: 'mute', delta: { event: 'mute', muted } };
    for (const listener of [...listeners]) listener(event);
  };
  const transport = new VoiceActivityStreamSet({ heartbeatMs: 15_000, maxQueue: 64 });
  const ac = new AbortController();
  const response = transport.open(source, new Request('http://x/events', { signal: ac.signal }));
  assert.equal(response.status, 200);
  for (const [name, value] of Object.entries(VOICE_EVENTS_HEADERS)) assert.equal(response.headers.get(name), value);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(transport.size, 1);
  assert.equal(listeners.size, 1);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = parseSseFrame(decoder.decode((await reader.read()).value));
  assert.equal(first.data.type, 'snapshot');
  assert.equal(first.id, 0);

  // Stall the consumer and emit 200 events: the connection keeps at most 64
  // queued deltas, drops the oldest and flags a snapshot resync.
  const connection = [...transport.streams][0];
  assert.ok(connection, 'the connection is tracked for closeAll');
  for (let i = 0; i < 200; i += 1) emitMute(i % 2 === 0);
  emitMute(true);
  assert.equal(connection.queue.length, 64, 'per-connection queue is bounded at maxQueue');
  assert.equal(connection.needsSnapshot, true, 'overflow requests a fresh snapshot before the next send');
  assert.equal(transport.size, 1);

  let frame = parseSseFrame(decoder.decode((await reader.read()).value));
  let beforeSnapshot = 0;
  while (frame.data.type !== 'snapshot' && beforeSnapshot < 3) {
    beforeSnapshot += 1;
    frame = parseSseFrame(decoder.decode((await reader.read()).value));
  }
  assert.equal(frame.data.type, 'snapshot');
  assert.ok(beforeSnapshot <= 1);
  assert.equal(frame.id, seq, 'snapshot seq is the latest seq');
  assert.equal(frame.data.muted, true);
  assert.equal(connection.queue.length, 0, 'the snapshot superseded the queued stale deltas');

  // One frame per pull: after the snapshot, the stream is waiting for demand.
  emitMute(false);
  const next = parseSseFrame(decoder.decode((await reader.read()).value));
  assert.equal(next.data.type, 'delta');
  assert.deepEqual(next.data.delta, { event: 'mute', muted: false });

  // Abort path.
  ac.abort();
  await delay(0);
  assert.equal(connection.closed, true);
  assert.equal(listeners.size, 0, 'abort unsubscribed');
  assert.equal(transport.size, 0, 'abort removed the connection from the set');
  assert.equal((await reader.read()).done, true);

  // closeAll path (plugin unload): an open connection is closed and unsubscribed.
  const response2 = transport.open(source, new Request('http://x/events'));
  assert.equal(transport.size, 1);
  assert.equal(listeners.size, 1);
  transport.closeAll();
  assert.equal(transport.size, 0);
  assert.equal(listeners.size, 0);
  await response2.body.cancel().catch(() => {});
  // L1: closeAll() is a permanent closed gate. A late open() registers
  // nothing (no source subscription, no heartbeat, no tracked connection) and
  // immediately hands back a closed stream.
  const response3 = transport.open(source, new Request('http://x/events'));
  assert.equal(response3.status, 200);
  assert.equal(transport.size, 0, 'open after closeAll does not register a connection');
  assert.equal(listeners.size, 0, 'open after closeAll does not subscribe to the source');
  const lateReader = response3.body.getReader();
  const lateRead = await lateReader.read();
  assert.equal(lateRead.done, true, 'a late open after closeAll is already closed');
  transport.closeAll(); // idempotent
  assert.equal(transport.size, 0);
  const f = formatVoiceActivityFrame({ ...snapshot(), seq: 7, type: 'delta', delta: { event: 'mute', muted: false } });
  assert.ok(f.startsWith('event: voice\nid: 7\ndata: '));
  assert.ok(f.endsWith('\n\n'));
  // Header constants are the documented SSE headers.
  assert.deepEqual({ ...VOICE_EVENTS_HEADERS }, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
  });
  // Pure phase helper re-exported for consumers of the package root.
  assert.equal(indexMod.deriveVoicePhase, deriveVoicePhase);
  assert.equal(indexMod.VOICE_SERVICE_KEY, SERVICE_KEY);
  assert.equal(indexMod.VOICE_EVENTS_PATH, VOICE_EVENTS_PATH);
});

test('older DSH downgrade: missing ctx.connection.fetch.register / ctx.provide does not break plugin load; one debug log; RPC still registered; no route', async (t) => {
  const s = await setupApply(t, { withFetch: false, withProvide: false });
  const { manager, fake, logs } = s;
  assert.equal(typeof manager.onVoiceActivity, 'function');
  assert.equal(typeof manager.getVoiceActivitySnapshot, 'function');
  assert.equal(fake.fetchRoutes.size, 0);
  assert.equal(fake.provided.size, 0);
  assert.equal(fake.rpcHandlers.has('/moss-concertante'), true, 'existing RPC control plane is unaffected');
  assert.equal(fake.effects.length, 2, 'existing ctx.effect count is unchanged');
  const debugText = logs.debug.map((args) => args.map(String).join(' '));
  const routeLogs = debugText.filter((text) => text.includes('fetch.register is unavailable'));
  assert.equal(routeLogs.length, 1, `exactly one debug downgrade log expected, got ${JSON.stringify(routeLogs)}`);
  assert.match(routeLogs[0], /moss-concertante\/events/);
  const serviceLogs = debugText.filter((text) => text.includes('ctx.provide is unavailable'));
  assert.equal(serviceLogs.length, 1);
  const warnings = logs.warn.map((args) => args.map(String).join(' '));
  assert.equal(warnings.some((text) => text.includes('voice activity SSE route') || text.includes(`${SERVICE_KEY} facade failed`)), false);
  // Voice activity still works in-process without the SSE transport.
  const events = [];
  manager.onVoiceActivity((event) => events.push(event));
  manager.setMuted(true);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].delta, { event: 'mute', muted: true });
  await fake.disposeEffects();
});

test('L1: plugin unload awaits route removal BEFORE closing SSE connections; a throwing removeRoute still leaves no connection, subscription or heartbeat behind', async (t) => {
  const s = await setupApply(t, { removeRouteThrows: true });
  const { manager, fake } = s;
  const route = fake.fetchRoutes.get(VOICE_EVENTS_PATH);
  assert.ok(route, 'fetch route was registered');
  const spy = installTimerSpy();
  t.after(() => spy.restore());
  const decoder = new TextDecoder();
  const baseListeners = manager.voiceActivity.listenerCount();
  const response = await spy.open(route);
  const reader = response.body.getReader();
  const first = await readFrame(reader, decoder);
  assert.equal(first.data.type, 'snapshot');
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners + 1);
  const heartbeat = spy.intervals[0];
  assert.ok(heartbeat, 'heartbeat installed for the open connection');

  let listenersDuringRemove = -1;
  fake.hooks.onRemoveRoute = () => {
    listenersDuringRemove = manager.voiceActivity.listenerCount();
  };
  await fake.disposeEffects();

  assert.equal(
    listenersDuringRemove,
    baseListeners + 1,
    'removeRoute is awaited first, while the connection is still open (closeAll runs after it)',
  );
  assert.equal(manager.voiceActivity.listenerCount(), baseListeners, 'closeAll still unsubscribed although removeRoute threw');
  assert.equal(spy.cleared.includes(heartbeat), true, 'closeAll still cleared the heartbeat although removeRoute threw');
  const ended = await reader.read();
  assert.equal(ended.done, true, 'the SSE response was closed');
  assert.equal(fake.provided.size, 0, 'the in-process facade is still withdrawn after the route-removal failure');
  assert.equal(fake.fetchRoutes.has(VOICE_EVENTS_PATH), true, 'sanity: the fake removal threw before deleting the route');
});
