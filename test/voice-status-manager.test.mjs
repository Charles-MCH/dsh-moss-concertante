// Manager integration for the read-only voice activity stream (contract v1):
// real GlobalVoiceManager + fake MOSS connection (EventEmitter) + real JSON
// store. Exercises the observeFrame funnel, onAudioOut/onRunAudioEnd/onStateChange
// observers, finishAudioRun backup, interruptPlayback, onPlaybackEvent and the
// auto-completed playback fallback; asserts event sequence, monotonic seq and
// snapshot consistency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');

const API_KEY = 'sk-test-voice-status-123456';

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
    this.closeCalls = 0;
    this.playbackRunCompleted = [];
    this.playbackCompleted = [];
    this.playbackStopped = [];
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-voice-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    this.closeCalls += 1;
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  async sendAppend() {}
  sendDelegationCancel() { return true; }
  async submitToolResult(callId, output) { return { ok: true, callId, output }; }
  sendAudioFrame() { return true; }
  async verifyVoice() { return { ok: true }; }
  sendPlaybackCompleted(...args) { this.playbackCompleted.push(args); return true; }
  sendPlaybackRunCompleted(...args) { this.playbackRunCompleted.push(args); return true; }
  sendPlaybackStopped(...args) { this.playbackStopped.push(args); return true; }
  getDiagnostics() { return { attempted: 0, sentOk: 0, state: this.state }; }
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-voice-status-'));
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logs = { debug: [], info: [], warn: [], error: [] };
  const logger = {
    debug: (...args) => logs.debug.push(args),
    info: (...args) => logs.info.push(args),
    warn: (...args) => logs.warn.push(args),
    error: (...args) => logs.error.push(args),
  };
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
    playbackCompletedGraceMs: options.playbackCompletedGraceMs ?? 60_000,
  });
  await manager.ensureReady();
  const events = [];
  const off = manager.onVoiceActivity((event) => events.push(event));
  const emit = (action, data = {}) => conn.emit('frame', { action, data, raw: { action, data } });
  const audio = (runId, turnId, chunkId) => conn.emit('audio', {
    data: Buffer.alloc(32, 1), sampleRate: 24000, chunkId, runId, turnId,
  });
  t.after(async () => {
    off();
    try { await manager.dispose(); } catch { /* ignore */ }
    try { await rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { manager, conn, events, emit, audio, fake, logs, setNow: (value) => { clock = value; } };
}

function assertDeltaStream(events) {
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    assert.equal(event.v, 1);
    assert.equal(event.type, 'delta');
    assert.equal(typeof event.seq, 'number');
    assert.ok(event.delta !== null, 'delta events always carry a delta');
    assert.equal(typeof event.at, 'number');
    assert.equal(typeof event.since, 'number');
    assert.ok(event.since <= event.at);
    assert.equal(typeof event.reason, 'string');
    assert.ok(event.prevPhase === null || typeof event.prevPhase === 'string');
    if (i > 0) assert.equal(event.seq, events[i - 1].seq + 1, 'seq increments by exactly one per published event');
  }
}

test('manager voice activity: state deltas, speech/listening/thinking, response.created, first flushed audio -> speaking, scopeEnd stays speaking, frame terminal -> idle; no-audio run exits thinking', async (t) => {
  const s = await setup(t);
  const initial = s.manager.getVoiceActivitySnapshot();
  assert.equal(initial.type, 'snapshot');
  assert.equal(initial.phase, 'idle');
  assert.equal(initial.seq, 0);

  const call = await s.manager.startCall();
  assert.equal(call.state, 'attached');
  const stateDeltas = s.events.filter((event) => event.delta.event === 'state');
  assert.equal(stateDeltas.length, 2, 'connecting + attached');
  assert.equal(stateDeltas[0].delta.callState, 'connecting');
  assert.equal(stateDeltas[0].delta.callEpoch, 1);
  assert.equal(stateDeltas[0].delta.callId, call.callId);
  assert.equal(stateDeltas[0].phase, 'connecting');
  assert.equal(stateDeltas[0].prevPhase, 'idle');
  assert.equal(stateDeltas[1].delta.callState, 'attached');
  assert.equal(stateDeltas[1].phase, 'idle');
  assert.equal(stateDeltas[1].prevPhase, 'connecting');
  assertDeltaStream(s.events);
  assert.equal(s.manager.getVoiceActivitySnapshot().seq, s.events.at(-1).seq);

  const markSpeech = s.events.length;
  s.emit('input.speech.started', {});
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'listening');
  assert.equal(snap.listening, true);
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.callId, call.callId);
  assert.equal(snap.callEpoch, 1);
  assert.equal(snap.callState, 'attached');
  assert.equal(snap.recoverable, false);
  assert.equal(snap.standby, false);
  assert.equal(snap.muted, false);
  assert.equal(snap.toolActive, 0);
  assert.deepEqual(snap.pending, { interactions: 0, approvals: 0, questions: 0, credentials: 0 });
  assert.equal(snap.lastError, null);
  assert.equal(snap.playback, null);
  assert.equal(snap.run, null);
  assert.deepEqual(s.events.at(-1).delta, { event: 'input.speech.started' });
  assert.equal(s.events.at(-1).reason, 'input.speech.started');

  s.emit('input.speech.stopped', {});
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.prevPhase, null, 'snapshot.prevPhase is always null');
  assert.equal(s.events.at(-1).prevPhase, 'listening', 'the speech.stopped delta carries the phase it left');
  assert.equal(snap.thinking, true);
  assert.equal(snap.listening, false);
  assert.equal(s.events.at(-1).prevPhase, 'listening');

  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.deepEqual(snap.run, { runId: 'r1', runIdSource: 'moss', turnId: 't1', kind: 'speech', audio: 'pending' });
  assert.equal(snap.phase, 'thinking');
  assert.deepEqual(s.events.at(-1).delta, {
    event: 'response.created', kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1',
  });

  // First MOSS audio chunk is only buffered; the first FLUSHED chunk is the
  // first chunk when the second one arrives (onAudioOut timing).
  s.audio('r1', 't1', 'c1');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking', 'a buffered (not yet flushed) chunk does not start speaking');
  s.audio('r1', 't1', 'c2');
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'speaking');
  assert.equal(snap.speaking, true);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'streaming');
  assert.deepEqual(snap.playback, { runId: 'r1', state: 'host-sent', at: 1000 });
  assert.deepEqual(s.events.at(-1).delta, { event: 'playback', runId: 'r1', state: 'host-sent' });
  assert.deepEqual(s.events.at(-2).delta, { event: 'audio.started', runId: 'r1', turnId: 't1' });

  // scopeEnd is not a terminal.
  s.conn.emit('audio-done', { runId: 'r1', turnId: 't1' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.deepEqual(s.events.at(-1).delta, { event: 'audio.scopeEnd', runId: 'r1' });
  assert.equal(snap.phase, 'speaking');
  assert.equal(snap.speaking, true);
  assert.equal(snap.run.audio, 'scopeEnded');

  // True terminal: response.ended.
  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't1' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(s.events.at(-1).reason, 'run.end');
  assert.deepEqual(s.events.at(-1).delta, { event: 'run.end', runId: 'r1', reason: 'ended' });
  assert.equal(s.events.at(-1).prevPhase, 'speaking');
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'ended');

  // A run with NO audio must still leave thinking at its true terminal.
  s.emit('response.created', { kind: 'speech', turn_id: 't2', run_id: 'r2' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.thinking, true);
  assert.deepEqual(snap.run, { runId: 'r2', runIdSource: 'moss', turnId: 't2', kind: 'speech', audio: 'pending' });
  s.emit('response.ended', { status: 'completed', run_id: 'r2', turn_id: 't2' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.deepEqual(s.events.at(-1).delta, { event: 'run.end', runId: 'r2', reason: 'ended' });
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.run.audio, 'ended');

  // Every emitted event is a delta with strictly monotonic seq; the snapshot
  // carries the latest seq and is authoritative for the same fields.
  assertDeltaStream(s.events);
  const finalSnap = s.manager.getVoiceActivitySnapshot();
  assert.equal(finalSnap.type, 'snapshot');
  assert.equal(finalSnap.delta, null);
  assert.equal(finalSnap.seq, s.events.at(-1).seq);
  assert.equal(finalSnap.phase, s.events.at(-1).phase);
  assert.equal(finalSnap.callState, 'attached');
  assert.equal(finalSnap.callEpoch, 1);
  assert.equal(s.events.slice(markSpeech).length, 9);
});

test('manager voice activity: backchannel run is published but never drives thinking/speaking', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.events.length = 0;
  s.emit('response.created', { kind: 'backchannel', turn_id: 't-bc', run_id: 'r-bc' });
  assert.deepEqual(s.events.at(-1).delta, {
    event: 'response.created', kind: 'backchannel', runId: 'r-bc', runIdSource: 'moss', turnId: 't-bc',
  });
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.run.kind, 'backchannel');
  s.audio('r-bc', 't-bc', 'c1');
  s.audio('r-bc', 't-bc', 'c2');
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'streaming');
  assert.deepEqual(s.events.at(-2).delta, { event: 'audio.started', runId: 'r-bc', turnId: 't-bc' });
  assert.deepEqual(s.events.at(-1).delta, { event: 'playback', runId: 'r-bc', state: 'host-sent' });
  s.conn.emit('audio-done', { runId: 'r-bc', turnId: 't-bc' });
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'idle');
  s.emit('response.ended', { status: 'completed', run_id: 'r-bc', turn_id: 't-bc' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.deepEqual(s.events.at(-1).delta, { event: 'run.end', runId: 'r-bc', reason: 'ended' });
  assertDeltaStream(s.events);
});

test('manager voice activity: local barge-in (interruptPlayback) emits barge-in + run.end(barge-in) and does not reopen speaking from the trailing carrier', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  s.audio('r1', 't1', 'c2');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'speaking');
  const mark = s.events.length;
  const result = s.manager.interruptPlayback();
  assert.equal(result.interrupted, true);
  const added = s.events.slice(mark);
  assert.deepEqual(added.map((event) => event.delta), [
    { event: 'barge-in', source: 'local', runId: 'r1' },
    { event: 'run.end', runId: 'r1', reason: 'barge-in' },
  ]);
  assert.equal(added[0].reason, 'barge-in');
  assert.equal(added[0].prevPhase, 'speaking');
  assert.equal(added[0].phase, 'idle');
  assert.equal(added[0].speaking, false);
  assert.equal(added[1].reason, 'run.end');
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.run.audio, 'ended');
  assert.equal(snap.seq, s.events.at(-1).seq);
  // The held chunk was flushed last:true for clients, but the tracker did not
  // re-emit audio.started for the already-ended run.
  assert.equal(added.some((event) => event.delta.event === 'audio.started'), false);
  assert.equal(s.conn.playbackStopped.length, 1, 'the existing playback.stopped path still ran');
  assertDeltaStream(s.events.slice(mark));
});

test('manager voice activity: stopCall/hangup ends active runs with reason hangup and reaches idle; seq is not reset', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  s.audio('r1', 't1', 'c2');
  s.emit('input.speech.started', {});
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'listening', 'listening outranks speaking');
  assert.equal(s.manager.getVoiceActivitySnapshot().speaking, true);
  const mark = s.events.length;
  const lastSeqBefore = s.events.at(-1).seq;
  const stopped = await s.manager.stopCall();
  assert.equal(stopped.stopped, true);
  const added = s.events.slice(mark);
  const runEnds = added.filter((event) => event.delta.event === 'run.end');
  assert.ok(runEnds.some((event) => event.delta.runId === 'r1' && event.delta.reason === 'hangup'));
  assert.ok(added.some((event) => event.delta.event === 'state' && event.delta.callState === 'idle'));
  assert.equal(added[0].delta.event, 'run.end', 'hangup terminal is reported before the idle state delta');
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.callState, 'idle');
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.listening, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'ended');
  assert.ok(snap.seq > lastSeqBefore);
  for (let i = mark + 1; i < s.events.length; i += 1) {
    assert.equal(s.events[i].seq, s.events[i - 1].seq + 1);
  }
});

test('manager voice activity: reconnect ends active runs with reason reconnect; reattach clears the connection phase', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  s.audio('r1', 't1', 'c2');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'speaking');

  const mark = s.events.length;
  s.conn.emit('state', 'reconnecting');
  let added = s.events.slice(mark);
  assert.deepEqual(added.map((event) => event.delta.event), ['state', 'run.end']);
  assert.equal(added[0].delta.callState, 'reconnecting');
  assert.equal(added[0].phase, 'reconnecting');
  assert.equal(added[0].prevPhase, 'speaking');
  assert.equal(added[0].speaking, false, 'state delta already reflects the terminated run');
  assert.deepEqual(added[1].delta, { event: 'run.end', runId: 'r1', reason: 'reconnect' });
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.callState, 'reconnecting');
  assert.equal(snap.phase, 'reconnecting');
  assert.equal(snap.speaking, false);
  assert.equal(snap.run.audio, 'ended');

  // Reattach: the connection re-applies configuration, then reports attached.
  s.conn.state = 'attached';
  const mark2 = s.events.length;
  s.conn.emit('attached', { sessionId: 'moss-fake-voice-1', reconnected: true });
  await waitUntil(() => s.manager.getCallSnapshot().state === 'attached', { timeoutMs: 2000 });
  await delay(0);
  added = s.events.slice(mark2);
  assert.ok(added.some((event) => event.delta.event === 'state' && event.delta.callState === 'attached'));
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.callState, 'attached');
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.listening, false);
  assert.equal(snap.run.audio, 'ended');
});

test('manager voice activity: response.done with a function_call is NOT a terminal; the deferred true terminal (second response.ended) ends the no-audio run and exits thinking', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't-tool', run_id: 'r-tool' });
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking');
  const mark = s.events.length;
  s.emit('response.done', {
    status: 'completed',
    response: { id: 'r-tool', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'concertante_voice_tasks' }] },
  });
  assert.equal(s.events.slice(mark).some((event) => event.delta.event === 'run.end'), false, 'function_call tool round is not a terminal');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking');
  assert.equal(s.manager.getVoiceActivitySnapshot().run.audio, 'pending');

  // First response.ended is deferred by the manager while the same run_id's
  // tool continuation is pending: the tracker must not end the run yet.
  s.emit('response.ended', { status: 'completed', run_id: 'r-tool', turn_id: 't-tool' });
  assert.equal(s.events.slice(mark).some((event) => event.delta.event === 'run.end'), false, 'first terminal during a tool round is deferred');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking');

  // Second terminal confirms the end; finishAudioRun reports it (no-audio run).
  s.emit('response.ended', { status: 'completed', run_id: 'r-tool', turn_id: 't-tool' });
  const ended = s.events.slice(mark).filter((event) => event.delta.event === 'run.end');
  assert.equal(ended.length, 1);
  assert.deepEqual(ended[0].delta, { event: 'run.end', runId: 'r-tool', reason: 'ended' });
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.run.audio, 'ended');
});

test('manager voice activity: playback receipts (playedRun / interrupted / chunk-level played) and the automatic fallback labelled auto-completed', async (t) => {
  const s = await setup(t, { playbackCompletedGraceMs: 30 });
  await s.manager.startCall();

  // Real playedRun receipt
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  s.audio('r1', 't1', 'c2');
  s.conn.emit('audio-done', { runId: 'r1', turnId: 't1' });
  assert.deepEqual(s.manager.getVoiceActivitySnapshot().playback.state, 'host-sent');
  // chunk-level `played` is NOT a run-level playback state and emits nothing
  const beforePlayed = s.events.length;
  assert.equal(s.manager.onPlaybackEvent({ kind: 'played', chunkId: 'c1', runId: 'r1', turnId: 't1' }), true);
  assert.equal(s.events.length, beforePlayed, 'chunk-level played is intentionally not published');
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'host-sent');
  // real full-run receipt
  const mark1 = s.events.length;
  assert.equal(s.manager.onPlaybackEvent({ kind: 'playedRun', runId: 'r1', turnId: 't1' }), true);
  assert.deepEqual(s.events.at(-1).delta, { event: 'playback', runId: 'r1', state: 'played-run' });
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'played-run');
  await delay(90);
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'played-run', 'real receipt cancels the fallback timer');
  assert.equal(s.events.slice(mark1).some((event) => event.delta.event === 'playback' && event.delta.state === 'auto-completed'), false);
  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't1' });

  // No client receipt: Host auto fallback -> auto-completed (never played-run)
  s.emit('response.created', { kind: 'speech', turn_id: 't2', run_id: 'r2' });
  s.audio('r2', 't2', 'c1');
  s.audio('r2', 't2', 'c2');
  s.conn.emit('audio-done', { runId: 'r2', turnId: 't2' });
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'host-sent');
  await waitUntil(() => s.manager.getVoiceActivitySnapshot().playback?.state === 'auto-completed', { timeoutMs: 2000 });
  const auto = s.events.filter((event) => event.delta.event === 'playback' && event.delta.runId === 'r2').at(-1);
  assert.deepEqual(auto.delta, { event: 'playback', runId: 'r2', state: 'auto-completed' });
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'auto-completed');
  assert.ok(s.conn.playbackRunCompleted.some((args) => args[0] === 'r2'), 'existing auto playback.completed send happened');
  assert.equal(s.events.some((event) => event.delta.event === 'playback' && event.delta.runId === 'r2' && event.delta.state === 'played-run'), false);
  s.emit('response.ended', { status: 'completed', run_id: 'r2', turn_id: 't2' });

  // Real interrupted receipt
  s.emit('response.created', { kind: 'speech', turn_id: 't3', run_id: 'r3' });
  s.audio('r3', 't3', 'c1');
  s.audio('r3', 't3', 'c2');
  s.conn.emit('audio-done', { runId: 'r3', turnId: 't3' });
  assert.equal(s.manager.onPlaybackEvent({ kind: 'interrupted', runId: 'r3', turnId: 't3', playedMs: 120 }), true);
  assert.deepEqual(s.events.at(-1).delta, { event: 'playback', runId: 'r3', state: 'interrupted' });
  assert.equal(s.manager.getVoiceActivitySnapshot().playback.state, 'interrupted');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'speaking', 'playback receipts do not end the run');
  s.emit('response.ended', { status: 'completed', run_id: 'r3', turn_id: 't3' });
  assertDeltaStream(s.events);
});

test('manager voice activity: throwing subscribers are isolated; unsubscribe works; seq keeps counting across calls and mute is orthogonal', async (t) => {
  const s = await setup(t);
  let goodEvents = 0;
  const offGood = s.manager.onVoiceActivity(() => { goodEvents += 1; });
  let badCalls = 0;
  const offBad = s.manager.onVoiceActivity(() => { badCalls += 1; throw new Error('subscriber exploded'); });
  await s.manager.startCall();
  assert.ok(goodEvents > 0);
  const before = s.events.length;
  s.emit('input.speech.started', {});
  assert.ok(s.events.length > before, 'a throwing subscriber does not break the tracker or other subscribers');
  assert.ok(badCalls >= 1, 'the throwing subscriber was invoked and its error swallowed');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'listening');
  const debugText = s.logs.debug.map((args) => args.map(String).join(' '));
  assert.equal(
    debugText.some((text) => text.includes('voice activity observer failed')),
    false,
    'subscriber errors are swallowed inside the tracker, not surfaced as a manager observer failure',
  );
  offBad();
  offGood();

  const markMute = s.events.length;
  s.manager.setMuted(true);
  assert.deepEqual(s.events.slice(markMute).map((event) => event.delta), [{ event: 'mute', muted: true }]);
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.muted, true);
  assert.equal(snap.phase, 'listening', 'mute never affects listening');
  assert.equal(snap.listening, true);
  const markMute2 = s.events.length;
  s.manager.setMuted(false);
  assert.deepEqual(s.events.slice(markMute2).map((event) => event.delta), [{ event: 'mute', muted: false }]);
  assert.equal(s.manager.getVoiceActivitySnapshot().muted, false);

  const oldSeq = s.events.at(-1).seq;
  await s.manager.stopCall();
  const second = await s.manager.startCall();
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.callEpoch, 2);
  assert.equal(snap.callId, second.callId);
  assert.equal(snap.callState, 'attached');
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.run, null, 'old-epoch run dropped');
  assert.equal(snap.playback, null);
  assert.equal(snap.listening, false, 'listening does not survive hangup + new call');
  assert.ok(snap.seq > oldSeq, 'seq never resets with the call');
  assertDeltaStream(s.events);
  for (let i = 1; i < s.events.length; i += 1) assert.equal(s.events[i].seq, s.events[i - 1].seq + 1);
  assert.equal(snap.seq, s.events.at(-1).seq);

  // dispose clears tracker listeners.
  await s.manager.dispose();
  assert.equal(s.manager.voiceActivity.listenerCount(), 0);
  const afterDispose = s.events.length;
  s.emit('input.speech.started', {});
  assert.equal(s.events.length, afterDispose);
});

test('M1 (manager): a terminal / upstream barge-in for an unknown ghost run does not clear thinking while a real run awaits audio', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'pending');

  // Ghost terminal frame → finishAudioRun reports run.end for the ghost run; r1
  // is still waiting for its audio, so thinking must stay true.
  s.emit('response.ended', { status: 'completed', run_id: 'ghost-1', turn_id: 't9' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, true);
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'pending');
  assert.ok(s.events.some((event) => event.delta.event === 'run.end' && event.delta.runId === 'ghost-1'));

  // Ghost upstream barge-in → barge-in(moss) + run.end(interrupted) for the
  // ghost, but r1 keeps waiting and thinking.
  const mark = s.events.length;
  s.emit('response.interrupted', { status: 'interrupted', run_id: 'ghost-2', turn_id: 't8' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, true);
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.run.runId, 'r1');
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'barge-in', source: 'moss', runId: 'ghost-2' },
    { event: 'run.end', runId: 'ghost-2', reason: 'interrupted' },
  ]);

  // The real run's terminal still leaves thinking normally.
  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't1' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.phase, 'idle');
  assertDeltaStream(s.events);
});

test('M2 (manager): a late frame/audio from the previous connection generation is ignored after a new call epoch', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  const staleFrame = s.conn.listeners('frame')[0];
  const staleAudio = s.conn.listeners('audio')[0];
  assert.equal(typeof staleFrame, 'function', 'captured the old generation frame handler');
  assert.equal(typeof staleAudio, 'function', 'captured the old generation audio handler');
  await s.manager.stopCall();
  const second = await s.manager.startCall();
  assert.equal(s.manager.getVoiceActivitySnapshot().callEpoch, 2);
  assert.equal(s.manager.getVoiceActivitySnapshot().callId, second.callId);

  s.events.length = 0;
  const markSeq = s.manager.getVoiceActivitySnapshot().seq;
  // Simulate in-flight callbacks of the old connection generation: they still
  // run (listener references) but must not reach the tracker for epoch 2.
  const oldFrame = (action, data) => staleFrame({ action, data, raw: { action, data } });
  oldFrame('input.speech.started', {});
  oldFrame('response.created', { kind: 'speech', run_id: 'r-stale', turn_id: 't-stale' });
  oldFrame('input.speech.stopped', {});
  staleAudio({ data: Buffer.alloc(32, 7), sampleRate: 24000, chunkId: 's1', runId: 'r-stale', turnId: 't-stale' });
  staleAudio({ data: Buffer.alloc(32, 7), sampleRate: 24000, chunkId: 's2', runId: 'r-stale', turnId: 't-stale' });
  oldFrame('response.ended', { status: 'completed', run_id: 'r-stale', turn_id: 't-stale' });

  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(s.events.length, 0, 'stale-generation signals publish no voice delta');
  assert.equal(snap.seq, markSeq);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.listening, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.run, null);
  assert.equal(snap.callEpoch, 2);
  assert.equal(snap.callId, second.callId);
  assertDeltaStream(s.events);
});

test('M3-1 (manager): id-less response.created placeholder never lingers when audio carries an explicit run_id; the real run ending exits thinking', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1' });
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.run.runIdSource, 'local');
  assert.equal(snap.run.runId, 'local-run-1');
  assert.equal(snap.run.audio, 'pending');
  assert.equal(snap.phase, 'thinking');

  s.audio('r-explicit', 't1', 'c1');
  s.audio('r-explicit', 't1', 'c2');
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.run.runId, 'r-explicit');
  assert.equal(snap.run.audio, 'streaming');
  assert.equal(snap.speaking, true);
  assert.equal(snap.phase, 'speaking');
  assert.deepEqual(
    [...s.manager.voiceActivity.runs.values()].filter((run) => run.active).map((run) => run.runId),
    ['r-explicit'],
    'the placeholder is re-keyed, not left active next to the real run',
  );
  assert.equal(s.manager.voiceActivity.runs.has('local-run-1'), false);

  s.emit('response.ended', { status: 'completed', run_id: 'r-explicit', turn_id: 't1' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.run.runId, 'r-explicit');
  assert.equal(snap.run.audio, 'ended');
  assert.equal([...s.manager.voiceActivity.runs.values()].some((run) => run.active), false, 'no ghost run remains active');
  assertDeltaStream(s.events);
});

test('M3-2 (manager): id-less response.created while the previous run is still open; next audio inherits lastAudio.runId and no placeholder lingers', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  s.audio('r1', 't1', 'c2');
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'speaking');
  assert.equal(s.manager.lastAudio.runId, 'r1');

  // New response without an id while r1 is still open: the manager pre-allocates
  // a local placeholder, but the next id-less audio chunk inherits r1.
  s.emit('response.created', { kind: 'speech', turn_id: 't2' });
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.run.runIdSource, 'local');
  assert.equal(snap.run.runId, 'local-run-1');
  assert.equal(s.manager.voiceActivity.runs.has('local-run-1'), true);

  const emitRawAudio = (chunkId, turnId) => s.conn.emit('audio', {
    data: Buffer.alloc(32, 1), sampleRate: 24000, chunkId, turnId,
  });
  emitRawAudio('c3', 't2'); // inherits lastAudio.runId (r1); also flushes c2
  emitRawAudio('c4', 't2'); // flushes c3 under the inherited r1
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(s.manager.lastAudio.runId, 'r1', 'audio without run_id inherited the still-open lastAudio.runId');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'streaming');
  assert.equal(s.manager.voiceActivity.runs.has('local-run-1'), false, 'the pre-allocated placeholder was dropped');
  assert.deepEqual(
    [...s.manager.voiceActivity.runs.values()].filter((run) => run.active).map((run) => run.runId),
    ['r1'],
  );

  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't2' });
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'ended');
  assert.equal([...s.manager.voiceActivity.runs.values()].some((run) => run.active), false, 'no ghost run remains active');
  assertDeltaStream(s.events);
});

test('M4-1: single buffered chunk + response.ended flushes first → audio.started, playback(host-sent), run.end', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1'); // the only chunk is still held back
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking');
  assert.equal(s.events.some((event) => event.delta.event === 'audio.started'), false);

  const mark = s.events.length;
  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't1' });
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'run.end', runId: 'r1', reason: 'ended' },
  ]);
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'ended');
  assertDeltaStream(s.events.slice(mark));
});

test('M4-2: single buffered chunk + response.done flushes first → audio.started, playback(host-sent), run.end(done)', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  const mark = s.events.length;
  s.emit('response.done', { status: 'completed', run_id: 'r1', turn_id: 't1', output: [] });
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'run.end', runId: 'r1', reason: 'done' },
  ]);
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assertDeltaStream(s.events.slice(mark));
});

test('M4-3: single buffered chunk + response.interrupted flushes first → audio.started, playback(host-sent), barge-in(moss), run.end(interrupted)', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  const mark = s.events.length;
  s.emit('response.interrupted', { status: 'interrupted', run_id: 'r1', turn_id: 't1' });
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'barge-in', source: 'moss', runId: 'r1' },
    { event: 'run.end', runId: 'r1', reason: 'interrupted' },
  ]);
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assertDeltaStream(s.events.slice(mark));
});

test('M4-4: single buffered chunk + audio.done scope end flushes first → audio.started, playback(host-sent), audio.scopeEnd; terminal ends the run', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.stopped', {});
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  const mark = s.events.length;
  s.conn.emit('audio-done', { runId: 'r1', turnId: 't1' });
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'audio.scopeEnd', runId: 'r1' },
  ]);
  let snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'speaking');
  assert.equal(snap.speaking, true);
  assert.equal(snap.run.audio, 'scopeEnded');

  const mark2 = s.events.length;
  s.emit('response.ended', { status: 'completed', run_id: 'r1', turn_id: 't1' });
  assert.deepEqual(s.events.slice(mark2).map((event) => event.delta), [
    { event: 'run.end', runId: 'r1', reason: 'ended' },
  ]);
  snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.run.audio, 'ended');
  assertDeltaStream(s.events.slice(mark));
});

test('M4-5: single buffered chunk + stopCall hangup flushes first → audio.started, playback(host-sent), run.end(hangup), then state idle', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1');
  const mark = s.events.length;
  await s.manager.stopCall();
  const added = s.events.slice(mark).map((event) => event.delta);
  assert.deepEqual(added.slice(0, 3), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'run.end', runId: 'r1', reason: 'hangup' },
  ]);
  assert.ok(added.some((delta) => delta.event === 'state' && delta.callState === 'idle'));
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'ended');
  assertDeltaStream(s.events.slice(mark));
});

test('M4-6: single buffered chunk + local interruptPlayback flushes first → audio.started, playback(host-sent), barge-in(local), run.end(barge-in)', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('response.created', { kind: 'speech', turn_id: 't1', run_id: 'r1' });
  s.audio('r1', 't1', 'c1'); // the only chunk is still held back
  assert.equal(s.manager.getVoiceActivitySnapshot().phase, 'thinking');
  const mark = s.events.length;
  const result = s.manager.interruptPlayback();
  assert.equal(result.interrupted, true);
  assert.deepEqual(s.events.slice(mark).map((event) => event.delta), [
    { event: 'audio.started', runId: 'r1', turnId: 't1' },
    { event: 'playback', runId: 'r1', state: 'host-sent' },
    { event: 'barge-in', source: 'local', runId: 'r1' },
    { event: 'run.end', runId: 'r1', reason: 'barge-in' },
  ]);
  const snap = s.manager.getVoiceActivitySnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.run.audio, 'ended');
  assert.equal(s.conn.playbackStopped.length, 1, 'the existing playback.stopped path still ran');
  assertDeltaStream(s.events.slice(mark));
});

test('L2 (manager): input.completed.outcome is a machine-code allowlist; free text never reaches the delta', async (t) => {
  const s = await setup(t);
  await s.manager.startCall();
  s.emit('input.speech.started', {});
  s.emit('input.completed', { outcome: 'turn_committed', run_id: 'r-ok' });
  assert.deepEqual(s.events.at(-1).delta, { event: 'input.completed', outcome: 'turn_committed', runId: 'r-ok' });

  s.emit('input.completed', { outcome: 'The user said a private sentence with SPACES and Caps!!', run_id: 'r-bad' });
  const bad = s.events.at(-1).delta;
  assert.equal(bad.event, 'input.completed');
  assert.equal(bad.outcome, 'unknown');
  assert.equal(JSON.stringify(bad).includes('private sentence'), false, 'raw text never appears in the delta');
  assert.equal(bad.runId, 'r-bad');

  s.emit('input.completed', { outcome: 'a'.repeat(120), run_id: 'r-long' });
  assert.equal(s.events.at(-1).delta.outcome, 'unknown', 'oversize outcome is not truncated into a machine code, it becomes unknown');

  s.emit('input.completed', { run_id: 'r-none' });
  assert.equal(s.events.at(-1).delta.outcome, null, 'absent outcome stays null');
  assertDeltaStream(s.events);
});
