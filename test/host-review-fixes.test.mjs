// Host-side review fixes: M4 (session-scoped turn keys), M5 (stale draft
// prefix / empty done), M7 (real-audio preroll manager→MOSS), M9 (done must
// not roll back a revision), L4 (revision-monotonic transcript fold),
// L5 (invalidFrame counter), M8 (per-call diagnostics files) and H7
// (client-diagnostics accepted into the diagnostics summary).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createMockDsh } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');

const API_KEY = 'sk-test-host-review-123456';
const OWNER = { principal: { kind: 'owner' } };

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
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-review-1';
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

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-review-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const fake = createFakeCtx(logger);
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  let clock = options.clock ?? 1000;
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
  const events = [];
  const off = manager.onTranscript((line) => events.push(line));
  t.after(() => off());
  const emit = (action, data) => conn.emit('frame', { action, data, raw: { action, data } });
  const lastEvent = () => events[events.length - 1];
  await manager.ensureReady();
  const snap = await manager.startCall();
  return { dir, store, conn, manager, emit, events, lastEvent, snap, setClock: (v) => { clock = v; } };
}

async function waitUntil(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

test('M4: a fresh MOSS session restarting turn numbering gets a new turn key; old rows are never overwritten or fused', async (t) => {
  const { store, conn, manager, emit, events, lastEvent, snap, setClock } = await setup(t);
  const callId = snap.callId;

  // Session 1, turn "1": confirmed.
  setClock(1000);
  emit('input.transcript.updated', { turn: '1', text: '旧会话第一句' });
  assert.equal(lastEvent().turn, '1:1');
  assert.equal(lastEvent().final, false);
  setClock(1050);
  emit('input.transcript.done', { turn: '1', text: '旧会话第一句。' });
  assert.equal(lastEvent().turn, '1:1');
  assert.equal(lastEvent().final, true);
  assert.equal(lastEvent().revision, 1);
  assert.equal(lastEvent().text, '旧会话第一句。');
  const turn1Events = events.filter((e) => e.turn === '1:1').length;

  // Fresh MOSS session (session_expired / sameSession=false): turn numbering restarts at "1".
  conn.emit('session-attached', { sessionId: 'moss-fake-review-2', sameSession: false, reconnected: true });
  setClock(2000);
  const eventsBeforeNewSession = events.length;
  emit('input.transcript.updated', { turn: '1', text: '新会话第一句' });
  assert.equal(lastEvent().turn, '2:1', 'same raw turn in a new MOSS session gets a new fold key');
  assert.equal(lastEvent().final, false, 'new session draft is NOT blocked by the old session confirmed entry');
  assert.equal(lastEvent().text, '新会话第一句');
  setClock(2050);
  emit('input.transcript.done', { turn: '1', text: '新会话第一句。' });
  assert.equal(lastEvent().turn, '2:1');
  assert.equal(lastEvent().final, true);
  assert.equal(lastEvent().revision, 1);
  assert.equal(lastEvent().text, '新会话第一句。');
  assert.equal(events.filter((e) => e.turn === '1:1').length, turn1Events, 'old session row events are untouched');
  assert.equal(events.slice(eventsBeforeNewSession).every((e) => e.turn === '2:1'), true);

  // Same-session turn semantics are unchanged: turn "2" of session 2 replaces in place.
  setClock(2100);
  emit('input.transcript.updated', { turn: '2', text: '后续句' });
  assert.equal(lastEvent().turn, '2:2');
  emit('input.transcript.updated', { turn: '2', text: '后续句补全' });
  assert.equal(events.filter((e) => e.turn === '2:2' && e.final === false).length, 2);
  assert.equal(events.filter((e) => e.turn === '2:2').at(-1).text, '后续句补全');
  setClock(2150);
  emit('input.transcript.done', { turn: '2', text: '后续句补全。' });
  assert.equal(lastEvent().turn, '2:2');
  assert.equal(lastEvent().final, true);

  // Diagnostics keep the raw MOSS turn plus the unique key and session generation.
  const state = await manager.getState();
  const transcripts = state.diagnostics.moss.userTranscripts;
  const first = transcripts.find((e) => e.turnKey === '1:1');
  const second = transcripts.find((e) => e.turnKey === '2:1');
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.rawTurn, '1');
  assert.equal(first.sessionGen, 1);
  assert.equal(second.rawTurn, '1');
  assert.equal(second.sessionGen, 2);
  assert.equal(transcripts.length, 3, 'both raw turn 1 entries survive (no collision) + session-2 turn 2');

  // Downstream fold keys (RPC recentTranscript, JSONL readTranscript) keep BOTH session rows.
  const recent = manager.controlPlane.getRecentTranscript();
  assert.deepEqual(
    recent.map((e) => [e.turn, e.text]),
    [['1:1', '旧会话第一句。'], ['2:1', '新会话第一句。'], ['2:2', '后续句补全。']],
  );
  const stateRes = await manager.handleRpc('state', {}, new AbortController().signal, OWNER);
  assert.equal(stateRes.ok, true);
  assert.deepEqual(stateRes.value.recentTranscript, recent);
  await waitUntil(async () => (await store.readTranscript(callId)).length === 3, 2000, 'transcript persistence');
  const folded = await store.readTranscript(callId);
  assert.deepEqual(
    folded.map((l) => [l.turn, l.text, l.revision]),
    [['1:1', '旧会话第一句。', 1], ['2:1', '新会话第一句。', 1], ['2:2', '后续句补全。', 1]],
  );
  const rawLines = (await readFile(path.join(store.dataDir, 'transcripts', `${callId}.jsonl`), 'utf8'))
    .trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.deepEqual(rawLines.map((l) => l.turn), ['1:1', '2:1', '2:2']);

  // Legacy no-turn frame still appends without any turn key.
  emit('input.transcript.done', { text: '旧式无 turn 行' });
  assert.equal(Object.hasOwn(lastEvent(), 'turn'), false);
  assert.equal(Object.hasOwn(lastEvent(), 'revision'), false);
  await waitUntil(async () => (await store.readTranscript(callId)).length === 4, 2000, 'legacy persistence');
});

test('M5/M9: stale previous-turn prefix is stripped from live drafts only; empty done never finalizes; a late done cannot roll back a revised line', async (t) => {
  const { store, manager, emit, events, lastEvent, snap, setClock } = await setup(t);
  const callId = snap.callId;

  setClock(1000);
  emit('input.transcript.updated', { turn: '1', text: '前一句' });
  setClock(1050);
  emit('input.transcript.done', { turn: '1', text: '前一句。' });
  assert.equal(lastEvent().final, true);

  // E3-style: turn 2's first updated begins with the whole confirmed turn 1 sentence.
  setClock(1100);
  emit('input.transcript.updated', { turn: '2', text: '前一句。新草稿' });
  assert.equal(lastEvent().turn, '1:2');
  assert.equal(lastEvent().text, '新草稿', 'known confirmed prefix is stripped from the live caption');
  assert.equal(lastEvent().final, false);
  // A draft that is ONLY the stale prefix emits nothing at all.
  const beforePrefixOnly = events.length;
  emit('input.transcript.updated', { turn: '2', text: '前一句。' });
  assert.equal(events.length, beforePrefixOnly, 'prefix-only draft never becomes the new turn caption');

  // done.text empty: never promote the (possibly poisoned) draft to final.
  const beforeEmptyDone = events.length;
  setClock(1150);
  emit('input.transcript.done', { turn: '2', text: '' });
  assert.equal(events.length, beforeEmptyDone, 'empty done emits no final line');
  const state = await manager.getState();
  const entry2 = state.diagnostics.moss.userTranscripts.find((e) => e.turnKey === '1:2');
  assert.ok(entry2);
  assert.equal(entry2.doneSeen, true);
  assert.equal(entry2.confirmed, false, 'empty done leaves the turn unfinalized');
  assert.equal(entry2.revision, 0);
  assert.equal(state.diagnostics.moss.doneEmptyTextIgnored, 1);
  // Nothing was persisted for turn 2 yet.
  await waitUntil(async () => (await store.readTranscript(callId)).some((l) => l.turn === '1:1'), 2000, 'turn 1 persisted');
  const afterEmpty = await store.readTranscript(callId);
  assert.equal(afterEmpty.some((l) => l.turn === '1:2'), false, 'unfinalized draft is not written to disk');

  // A real done later still finalizes cleanly.
  setClock(1200);
  emit('input.transcript.done', { turn: '2', text: '新草稿补全。' });
  assert.equal(lastEvent().final, true);
  assert.equal(lastEvent().turn, '1:2');
  assert.equal(lastEvent().text, '新草稿补全。');
  assert.equal(lastEvent().revision, 1);
  await waitUntil(async () => (await store.readTranscript(callId)).some((l) => l.turn === '1:2'), 2000, 'turn 2 finalized persisted');

  // M9: revised replaces the confirmed turn; a late duplicate done (older text) must not roll it back.
  setClock(1300);
  emit('input.transcript.revised', { turn: '2', text: '新草稿补全，修订后的最终版。', previous: '新草稿补全。' });
  assert.equal(lastEvent().revision, 2);
  assert.equal(lastEvent().text, '新草稿补全，修订后的最终版。');
  const beforeLateDone = events.length;
  setClock(1350);
  emit('input.transcript.done', { turn: '2', text: '新草稿补全。' });
  assert.equal(events.length, beforeLateDone, 'late stale done is ignored after a revision');
  const afterLate = await manager.getState();
  const entry2After = afterLate.diagnostics.moss.userTranscripts.find((e) => e.turnKey === '1:2');
  assert.equal(entry2After.revision, 2, 'revision stays monotonic');
  assert.equal(afterLate.diagnostics.moss.doneIgnoredAfterRevision, 1);
  assert.equal(afterLate.diagnostics.moss.stalePrefixStripped >= 1, true);
  await waitUntil(async () => {
    const lines = await store.readTranscript(callId);
    const line = lines.find((l) => l.turn === '1:2');
    return line?.text === '新草稿补全，修订后的最终版。';
  }, 2000, 'revised text persisted');
  const finalLine = (await store.readTranscript(callId)).find((l) => l.turn === '1:2');
  assert.equal(finalLine.revision, 2, 'store fold keeps the revision, not the late done');
});

test('M7: manager→MOSS preroll keeps REAL frames only, replays FIFO on re-attach, and evicts oldest beyond the 3000ms bound', async (t) => {
  const { conn, manager, emit } = await setup(t);
  const frame = (tag, bytes = 640) => {
    const b = Buffer.alloc(bytes);
    b.fill(tag);
    return b;
  };
  conn.audioResult = false;
  const f1 = frame(1);
  const f2 = frame(2);
  assert.deepEqual(manager.sendAudioUp(f1), { accepted: false, reason: 'connectionReturnedFalse' });
  assert.deepEqual(manager.sendAudioUp(f2), { accepted: false, reason: 'connectionReturnedFalse' });
  let diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.preroll.pendingFrames, 2);
  assert.equal(diag.preroll.pendingBytes, 1280);
  assert.equal(diag.preroll.enqueuedFrames, 2);
  assert.equal(diag.dropped.connectionReturnedFalse, 2);
  assert.equal(conn.audioCalls, 0, 'nothing accepted while the connection refuses');

  // Re-attach: buffered real frames are replayed in order, byte-for-byte.
  conn.audioResult = true;
  conn.emit('attached', { sessionId: conn.sessionId, sameSession: true });
  assert.equal(conn.audioCalls, 2);
  assert.deepEqual(conn.sentFrames, [f1, f2], 'replayed frames are the original real audio, in order');
  assert.equal(conn.sentFrames.every((b) => b.length === 640 && !b.every((x) => x === 0)), true, 'no zero/silence frames are synthesized');
  diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.preroll.pendingFrames, 0);
  assert.equal(diag.preroll.flushedFrames, 2);
  assert.equal(diag.preroll.flushedBytes, 1280);
  assert.equal(diag.sentOk, 2);

  // Overflow bound (M7 final): 3000 ms of 16 kHz mono PCM16 = 96000 B, matching
  // Android's UplinkConfig.prerollMs = 3000. 220 x 640B = 140800B > 96000B:
  // the oldest 70 frames are evicted, the newest 150 (= exactly 3000 ms) stay.
  conn.audioResult = false;
  conn.sentFrames.length = 0;
  const many = [];
  for (let i = 0; i < 220; i += 1) {
    const b = Buffer.alloc(640);
    b.writeUInt32LE(i + 1000, 0);
    many.push(b);
    manager.sendAudioUp(b);
  }
  diag = (await manager.getState()).diagnostics.uplink;
  assert.equal(diag.preroll.maxMs, 3000);
  assert.equal(diag.preroll.maxBytes, 96000);
  assert.equal(diag.preroll.maxFrames, 300);
  assert.equal(diag.preroll.pendingFrames, 150);
  assert.equal(diag.preroll.pendingBytes, 96000);
  assert.equal(diag.preroll.droppedOverflowFrames, 70);
  assert.equal(diag.preroll.droppedOverflowBytes, 44800);
  assert.equal(diag.preroll.pendingBytes <= diag.preroll.maxBytes, true, 'preroll is bounded by bytes');
  conn.audioResult = true;
  conn.emit('attached', { sessionId: conn.sessionId, sameSession: true });
  assert.equal(conn.sentFrames.length, 150);
  assert.deepEqual(conn.sentFrames, many.slice(70), 'FIFO keeps the newest 3000ms of real audio');
  // A new live frame after all pending frames were drained is sent directly.
  const fresh = frame(9);
  assert.deepEqual(manager.sendAudioUp(fresh), { accepted: true });
  assert.deepEqual(conn.sentFrames.at(-1), fresh);

  // L5: invalid frames are attributed to dropped.invalidFrame, not connectionReturnedFalse.
  const beforeInvalid = (await manager.getState()).diagnostics.uplink.dropped;
  assert.deepEqual(manager.sendAudioUp('not-a-buffer'), { accepted: false, reason: 'invalidFrame' });
  const afterInvalid = (await manager.getState()).diagnostics.uplink.dropped;
  assert.equal(afterInvalid.invalidFrame, beforeInvalid.invalidFrame + 1);
  assert.equal(afterInvalid.connectionReturnedFalse, beforeInvalid.connectionReturnedFalse);
});

test('M8/H7/L4: per-call diagnostics files (migration, retention, clientDiagnostics replacement) and revision-monotonic transcript fold', async (t) => {
  // --- store-level M8/L4 ---
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-review-store-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const store = new JsonStore({ dataDir: dir, limits: { maxCalls: 2 } });
  await store.startCall({ callId: 'call-a' });
  await store.startCall({ callId: 'call-b' });
  await store.writeCallDiagnostics('call-a', { schema: 'moss-concertante/call-diagnostics/v1', marker: 'A' });
  await store.writeCallDiagnostics('call-b', { schema: 'moss-concertante/call-diagnostics/v1', marker: 'B' });
  assert.equal(await exists(path.join(dir, 'diagnostics', 'call-a.json')), true);
  const callsJson = await readFile(path.join(dir, 'calls.json'), 'utf8');
  assert.equal(callsJson.includes('diagnostics'), false, 'calls.json never stores diagnostics payloads');
  // Starting a third call evicts the oldest (call-a) together with its diagnostics file.
  await store.startCall({ callId: 'call-c' });
  assert.equal(await exists(path.join(dir, 'diagnostics', 'call-a.json')), false, 'evicted call diagnostics are removed');
  assert.equal(await exists(path.join(dir, 'diagnostics', 'call-b.json')), true);
  await store.removeCall('call-b');
  assert.equal(await exists(path.join(dir, 'diagnostics', 'call-b.json')), false, 'removed call diagnostics are removed');

  // Legacy inline diagnostics migration.
  const legacyDir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-review-legacy-'));
  t.after(async () => { await rm(legacyDir, { recursive: true, force: true }); });
  await writeFile(path.join(legacyDir, 'calls.json'), JSON.stringify([{
    callId: 'legacy-1',
    startedAt: 1,
    targetSessionIds: [],
    taskIds: [],
    transcriptPath: 'transcripts/legacy-1.jsonl',
    diagnostics: { schema: 'old', marker: 'legacy' },
  }]));
  const legacy = new JsonStore({ dataDir: legacyDir });
  const legacyCall = await legacy.getCall('legacy-1');
  assert.equal(legacyCall.diagnostics, undefined, 'inline diagnostics moved out of the call record');
  assert.deepEqual(await legacy.readCallDiagnostics('legacy-1'), { schema: 'old', marker: 'legacy' });
  assert.equal((await readFile(path.join(legacyDir, 'calls.json'), 'utf8')).includes('"diagnostics"'), false);
  assert.equal(await exists(path.join(legacyDir, 'diagnostics', 'legacy-1.json')), true);

  // L4: revision is authoritative for the fold; lower-revision late lines never win.
  await store.appendTranscript('call-c', { role: 'user', turn: '1:1', revision: 3, text: 'rev3', at: 10 });
  await store.appendTranscript('call-c', { role: 'user', turn: '1:1', revision: 2, text: 'rev2-late', at: 10 });
  await store.appendTranscript('call-c', { role: 'user', turn: '1:1', revision: 3, text: 'rev3-tie-later', at: 10 });
  await store.appendTranscript('call-c', { role: 'user', turn: '1:2', revision: 1, text: 'old-rev', at: 20 });
  await store.appendTranscript('call-c', { role: 'user', turn: '1:2', text: 'no-revision-later', at: 20 });
  const folded = await store.readTranscript('call-c');
  assert.deepEqual(folded.map((l) => [l.turn, l.text, l.revision ?? null]), [
    ['1:1', 'rev3-tie-later', 3],
    ['1:2', 'no-revision-later', null],
  ]);

  // --- manager-level H7 + M8: clientDiagnostics replaces wholesale and is persisted ---
  const { manager, store: mstore, snap } = await setup(t);
  const firstReport = {
    schema: 'moss-concertante/client-diagnostics/v1', v: 1, final: false, at: 111, uptimeMs: 500,
    uplink: { capturedFrames: 10, sentOk: 8, dropBackpressure: 2, lastSeq: 7, allocatedSeq: -1 },
    capture: { phase: 'LIVE', active: true, framesProduced: 10, overrunSuspected: 0, readDtMaxMs: 42 },
  };
  const secondReport = { ...firstReport, at: 222, uptimeMs: 1500, final: true, uplink: { capturedFrames: 100, sentOk: 90 } };
  manager.reportClientDiagnostics(firstReport);
  manager.reportClientDiagnostics(secondReport);
  const state = await manager.getState();
  assert.deepEqual(state.diagnostics.clientDiagnostics, secondReport, 'newest report replaces the previous one (no summing)');
  await manager.stopCall();
  const diag = await mstore.readCallDiagnostics(snap.callId);
  assert.deepEqual(diag.clientDiagnostics, secondReport);
  assert.equal(diag.clientDiagnostics.uplink.capturedFrames, 100);
  assert.equal(await exists(path.join(mstore.dataDir, 'diagnostics', `${snap.callId}.json`)), true);
  await waitUntil(async () => (await readFile(path.join(mstore.dataDir, 'calls.json'), 'utf8')).includes(snap.callId), 2000, 'call indexed');
  const callsAfter = await readFile(path.join(mstore.dataDir, 'calls.json'), 'utf8');
  assert.equal(callsAfter.includes('capturedFrames'), false, 'client diagnostics never bloat calls.json');
});
