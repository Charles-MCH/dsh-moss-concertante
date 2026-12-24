// Host-side turn state machine + uplink observability tests.
// Uses the TypeScript sources directly (Node type stripping), a fake MOSS
// connection for deterministic frame injection, and the real JSON store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createMockDsh } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');

const API_KEY = 'sk-test-host-uplink-123456';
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
    this.audioThrows = false;
    this.audioCalls = 0;
    this.closeCalls = 0;
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-turn-1';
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
  sendAudioFrame() {
    if (this.audioThrows) throw new Error('fake connection audio send threw');
    this.audioCalls += 1;
    return this.audioResult;
  }
  async verifyVoice() { return { ok: true }; }
  sendPlaybackCompleted() { return true; }
  sendPlaybackRunCompleted() { return true; }
  sendPlaybackStopped() { return true; }
  getDiagnostics() {
    return { attempted: 7, sentOk: 2, state: this.state };
  }
}

test('user transcript state machine: updated replaces its own turn draft, done confirms, revised replaces by turn without adding a row, completed links outcome/run_id, legacy no-turn behavior is unchanged', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-turn-'));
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
  const capturedOptions = [];
  let clock = 1000;
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: (options) => {
      capturedOptions.push(options);
      return conn;
    },
    mossUrl: 'ws://fake.invalid/realtime',
    logger,
    now: () => clock,
    createToolRegistry: () => dsh.tools,
    playbackCompletedGraceMs: 60_000,
  });
  const events = [];
  const off = manager.onTranscript((line) => events.push(line));
  const emit = (action, data) => conn.emit('frame', { action, data, raw: { action, data } });
  const lastEvent = () => events[events.length - 1];
  try {
    await manager.ensureReady();
    const snap = await manager.startCall();
    assert.equal(snap.state, 'attached');
    const callId = snap.callId;
    assert.ok(callId);

    // The manager falls back to the Host logger for the connection-level logger.
    assert.equal(capturedOptions.length, 1);
    assert.equal(capturedOptions[0].logger, logger, 'MossConnection receives the Host logger when mossLogger is not explicit');

    // --- updated drafts: whole-text replacement per turn, never append/cross-turn accumulation.
    clock = 1000;
    emit('input.transcript.updated', { turn: '2', text: '第一句', stable_text: '第一句' });
    assert.deepEqual(lastEvent(), { role: 'user', text: '第一句', at: 1000, callId, final: false, turn: '1:2', revision: 0 });
    clock = 1050;
    emit('input.transcript.updated', { turn: '2', text: '第一句，完整。', stable_text: '第一句，完整。' });
    assert.equal(lastEvent().text, '第一句，完整。');
    clock = 1100;
    emit('input.transcript.done', { turn: '2', text: '第一句，完整。' });
    assert.deepEqual(lastEvent(), { role: 'user', text: '第一句，完整。', at: 1000, callId, final: true, turn: '1:2', revision: 1 });
    const turn2EventsBefore = events.filter((e) => e.turn === '1:2').length;

    // Turn 3's first updated starts with turn 2's whole sentence (real p16 E3 behavior),
    // then shrinks/reset to new text. Each updated REPLACES turn 3's own draft; turn 2 is untouched.
    clock = 1200;
    emit('input.transcript.updated', { turn: '3', text: '第一句，完整。第二句', stable_text: '第一句，完整。第二句' });
    assert.equal(lastEvent().turn, '1:3');
    assert.equal(lastEvent().text, '第二句', 'M5: the previous confirmed turn prefix is stripped from the live draft');
    assert.equal(events.filter((e) => e.turn === '1:2').length, turn2EventsBefore, 'turn 2 draft/final events are not changed by turn 3 updates');
    clock = 1250;
    emit('input.transcript.updated', { turn: '3', text: '第二句', stable_text: '第二句' });
    assert.equal(lastEvent().text, '第二句', 'updated replaces the whole draft; the stale previous-turn prefix is gone');
    assert.equal(lastEvent().at, 1200, 'all versions of one turn keep the first-seen at');
    // A late draft after done must not overwrite the final.
    clock = 1300;
    emit('input.transcript.done', { turn: '3', text: '第二句，补全句尾。' });
    assert.equal(lastEvent().text, '第二句，补全句尾。');
    assert.equal(lastEvent().final, true);
    assert.equal(lastEvent().revision, 1);
    const eventsAfterDone = events.length;
    clock = 1320;
    emit('input.transcript.updated', { turn: '3', text: '迟到的草稿不应覆盖定稿' });
    assert.equal(events.length, eventsAfterDone, 'updated after done is ignored');

    // --- response.created backchannel arrives BEFORE done in the real service and must not
    // count as "response created" for revisedAfterResponseCreated.
    clock = 1400;
    emit('response.created', { kind: 'backchannel', turn_id: '3', run_id: 'run-bc' });
    clock = 1450;
    emit('input.transcript.revised', { turn: '3', text: '第二句，修订后的最终文本。', previous: '第二句，补全句尾。' });
    assert.equal(lastEvent().final, true);
    assert.equal(lastEvent().turn, '1:3');
    assert.equal(lastEvent().revision, 2);
    assert.equal(lastEvent().at, 1200, 'revised replaces in place keeping first-seen at');
    assert.equal(lastEvent().text, '第二句，修订后的最终文本。');
    assert.equal(events.filter((e) => e.turn === '1:3' && e.final === true).length, 2, 'done + revised are two versions of ONE turn, not two rows');

    // Main speech response.created, then another revision: now the delta is counted.
    clock = 1500;
    emit('response.created', { kind: 'speech', turn_id: '3', run_id: 'run-main' });
    clock = 1750;
    emit('input.transcript.revised', { turn: '3', text: '第二句，最终修订。', previous: '第二句，修订后的最终文本。' });
    assert.equal(lastEvent().revision, 3);
    assert.equal(lastEvent().text, '第二句，最终修订。');

    // --- input.completed links outcome + run_id to the turn.
    clock = 1800;
    emit('input.completed', { turn: '3', outcome: 'response', run_id: 'run-main' });
    clock = 1900;
    emit('input.speech.started', {});
    clock = 1950;
    emit('input.speech.stopped', {});

    // --- revised with no prior done is still applied (protocol robustness) and counted.
    clock = 2000;
    emit('input.transcript.revised', { turn: '9', text: '没有 done 的修订', previous: '' });
    assert.equal(lastEvent().turn, '1:9');
    assert.equal(lastEvent().revision, 1);
    assert.equal(lastEvent().final, true);

    // --- legacy frame without data.turn: append-only, no turn/revision on events or disk.
    clock = 2100;
    emit('input.transcript.done', { text: '旧式无 turn 行', turn_id: 'x' });
    assert.equal(lastEvent().role, 'user');
    assert.equal(lastEvent().text, '旧式无 turn 行');
    assert.equal(lastEvent().final, true);
    assert.equal(Object.hasOwn(lastEvent(), 'turn'), false);
    assert.equal(Object.hasOwn(lastEvent(), 'revision'), false);

    // --- manager uplink accounting + structured sendAudioUp results.
    // The legacy global mute flag never gates sendAudioUp: per-connection mute
    // is enforced in the gateway before a frame reaches the manager.
    const globalMuteCommands = [];
    manager.setConnectionMuteHandler((muted) => { globalMuteCommands.push(muted); });
    manager.mute(true);
    assert.equal(manager.isMuted(), true);
    assert.deepEqual(globalMuteCommands, [true], 'legacy global mute reaches the gateway handler (RPC call.mute path)');
    assert.deepEqual(manager.sendAudioUp(Buffer.alloc(640)), { accepted: true }, 'global flag never drops uplink at the manager');
    manager.mute(false);
    assert.equal(manager.isMuted(), false);
    assert.deepEqual(globalMuteCommands, [true, false]);
    manager.setConnectionMuteHandler(null);
    conn.audioResult = true;
    assert.deepEqual(manager.sendAudioUp(Buffer.alloc(640)), { accepted: true });
    conn.audioResult = false;
    assert.deepEqual(manager.sendAudioUp(Buffer.alloc(640)), { accepted: false, reason: 'connectionReturnedFalse' });
    conn.audioThrows = true;
    assert.deepEqual(manager.sendAudioUp(Buffer.alloc(640)), { accepted: false, reason: 'threw' });
    conn.audioThrows = false;
    conn.audioResult = true;
    assert.equal(manager.sendAudioFrame(Buffer.alloc(640)), true, 'legacy boolean sendAudioFrame stays compatible');

    // --- JSONL is append-only; readTranscript folds revisions into one logical line per turn.
    const expectedTurn3 = '第二句，最终修订。';
    const legacyLine = { role: 'user', text: '旧式无 turn 行', at: 2100 };
    await waitUntil(async () => {
      const lines = await store.readTranscript(callId);
      return lines.length === 4 && lines.some((line) => line.turn === '1:3' && line.text === expectedTurn3);
    }, 2000, 'transcript persistence');
    const folded = await store.readTranscript(callId);
    assert.deepEqual(
      folded.map((line) => [line.role, line.turn ?? null, line.text, line.revision ?? null]),
      [
        ['user', '1:2', '第一句，完整。', 1],
        ['user', '1:3', expectedTurn3, 3],
        ['user', '1:9', '没有 done 的修订', 1],
        ['user', null, '旧式无 turn 行', null],
      ],
      'readTranscript folds each (role, turn) to its newest revision; legacy no-turn lines stay as-is',
    );
    assert.equal(folded[1].at, 1200, 'folded turn keeps first-seen at');
    const rawFile = await readFile(path.join(dir, 'transcripts', `${callId}.jsonl`), 'utf8');
    const rawLines = rawFile.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rawLines.length, 6, 'raw JSONL keeps every confirmed revision as an audit trail (drafts are not persisted)');
    assert.deepEqual(
      rawLines.filter((line) => line.turn === '1:3').map((line) => [line.text, line.revision, line.at]),
      [
        ['第二句，补全句尾。', 1, 1200],
        ['第二句，修订后的最终文本。', 2, 1200],
        [expectedTurn3, 3, 1200],
      ],
      'revised lines append with turn/revision; no previous plaintext diff is persisted',
    );
    for (const line of rawLines) assert.equal(Object.hasOwn(line, 'previous'), false);

    // --- RPC recentTranscript: one row per turn, newest text/revision, no stacked drafts/revisions.
    const recent = manager.controlPlane.getRecentTranscript();
    assert.deepEqual(
      recent.map((entry) => [entry.role, entry.turn ?? null, entry.text, entry.revision ?? null]),
      [
        ['user', '1:2', '第一句，完整。', 1],
        ['user', '1:3', expectedTurn3, 3],
        ['user', '1:9', '没有 done 的修订', 1],
        ['user', null, '旧式无 turn 行', null],
      ],
      'ControlPlane ring buffer upserts user rows by turn and keeps legacy no-turn rows append-only',
    );
    const stateRes = await manager.handleRpc('state', {}, new AbortController().signal, OWNER);
    assert.equal(stateRes.ok, true);
    assert.deepEqual(stateRes.value.recentTranscript, recent, 'state RPC exposes the same turn-coalesced recentTranscript');

    // --- MOSS frame/turn diagnostics (counts/lengths/ids/timestamps only; never transcript text).
    let state = await manager.getState();
    let diag = state.diagnostics;
    assert.deepEqual(diag.uplink, {
      in: 5,
      sentOk: 5,
      dropped: { disposed: 0, noConnection: 0, connectionReturnedFalse: 1, threw: 1, invalidFrame: 0 },
      preroll: {
        maxMs: 3000,
        maxBytes: 96000,
        maxFrames: 300,
        pendingFrames: 0,
        pendingBytes: 0,
        enqueuedFrames: 2,
        enqueuedBytes: 1280,
        flushedFrames: 2,
        flushedBytes: 1280,
        droppedOverflowFrames: 0,
        droppedOverflowBytes: 0,
      },
    });
    assert.deepEqual(diag.moss.inputTranscript, { updated: 5, done: 3, revised: 3 });
    assert.equal(diag.moss.doneIgnoredAfterRevision, 0);
    assert.equal(diag.moss.doneEmptyTextIgnored, 0);
    assert.equal(diag.moss.stalePrefixStripped, 1);
    assert.equal(diag.moss.framesByAction['input.transcript.updated'], 5);
    assert.equal(diag.moss.framesByAction['input.transcript.done'], 3);
    assert.equal(diag.moss.framesByAction['input.transcript.revised'], 3);
    assert.equal(diag.moss.framesByAction['input.completed'], 1);
    assert.equal(diag.moss.framesByAction['input.speech.started'], 1);
    assert.equal(diag.moss.framesByAction['input.speech.stopped'], 1);
    assert.equal(diag.moss.framesByAction['response.created'], 2);
    assert.equal(diag.moss.revisedWithNoPriorDone, 1);
    assert.equal(diag.moss.doneOverwrittenByRevision, 2);
    assert.equal(diag.moss.revisedAfterResponseCreated, 1, 'backchannel response.created is excluded; only speech counts');
    assert.equal(diag.moss.revisedAfterResponseCreatedLastMs, 250);
    assert.equal(diag.moss.revisedAfterResponseCreatedMaxMs, 250);
    assert.equal(diag.moss.revisedPreviousMismatch, 0);
    assert.deepEqual(diag.moss.responseCreated.byKind, { backchannel: 1, speech: 1 });
    assert.deepEqual(diag.moss.inputCompleted.byOutcome, { response: 1 });
    assert.deepEqual(diag.moss.inputCompleted.last, { at: 1800, turn: '3', outcome: 'response', runId: 'run-main' });
    assert.equal(diag.moss.inputSpeech.lastStartedAt, 1900);
    assert.equal(diag.moss.inputSpeech.lastStoppedAt, 1950);
    const turn3 = diag.moss.userTranscripts.find((entry) => entry.rawTurn === '3');
    assert.ok(turn3);
    assert.equal(turn3.turnKey, '1:3');
    assert.equal(turn3.sessionGen, 1);
    assert.equal(turn3.textLen, expectedTurn3.length);
    assert.equal(turn3.doneSeen, true);
    assert.equal(turn3.revisedSeen, true);
    assert.equal(turn3.revision, 3);
    assert.equal(turn3.isChanged, true);
    assert.equal(turn3.confirmed, true);
    assert.deepEqual(turn3.completed, { outcome: 'response', runId: 'run-main', at: 1800 });
    assert.equal(turn3.backchannelCreatedAt, 1400);
    assert.equal(turn3.speechCreatedAt, 1500);
    const turn9 = diag.moss.userTranscripts.find((entry) => entry.rawTurn === '9');
    assert.equal(turn9.doneSeen, false);
    assert.equal(turn9.revisedSeen, true);
    assert.equal(diag.moss.userTranscripts.some((entry) => entry.rawTurn === '2' && entry.textLen === '第一句，完整。'.length), true);
    assert.deepEqual(diag.connection, { attempted: 7, sentOk: 2, state: 'attached' });
    assert.equal(diag.gatewayUplink, null);
    // No transcript text or secret may appear anywhere in diagnostics/state.
    const stateJson = JSON.stringify(state);
    assert.equal(stateJson.includes('最终修订'), false, 'getState diagnostics never contain transcript text');
    assert.equal(stateJson.includes(API_KEY), false);

    // --- gateway snapshot is attached to diagnostics and persisted with the call summary.
    const gatewaySummary = {
      updatedAt: 1,
      received: 5,
      accepted: 4,
      forwardedToHost: 4,
      bytes: 2560,
      droppedByMute: 0,
      droppedByArbitration: 1,
      rejected: {
        seqNonInt: 0, seqNotIncreasing: 0, badBase64: 0, invalidLength: 0, empty: 0, oversized: 0, tokenCheckError: 0, closedOrDisposed: 0,
      },
      gaps: { gapsCount: 1, missingFrames: 2, maxGap: 2, lastGapAt: 99 },
      host: { accepted: 3, rejected: 1, rejectedByReason: { muted: 1 }, threw: 0, unknown: 0 },
      connections: [],
      arbitration: { switchCount: 3, lastSwitchAt: 2500, selectedConnectionId: 2 },
    };
    manager.reportGatewayUplinkDiagnostics(gatewaySummary);
    state = await manager.getState();
    assert.deepEqual(state.diagnostics.gatewayUplink, gatewaySummary);

    const stopped = await manager.stopCall();
    assert.equal(stopped.stopped, true);
    const record = await store.getCall(callId);
    assert.ok(record);
    assert.equal(record.diagnostics, undefined, 'M8: calls.json carries no inline diagnostics blob');
    const diagnostics = await store.readCallDiagnostics(callId);
    assert.ok(diagnostics, 'diagnostics/<callId>.json keeps the per-call summary');
    assert.equal(diagnostics.schema, 'moss-concertante/call-diagnostics/v1');
    assert.equal(diagnostics.callId, callId);
    assert.deepEqual(diagnostics.host.uplink, {
      in: 5,
      sentOk: 5,
      dropped: { disposed: 0, noConnection: 0, connectionReturnedFalse: 1, threw: 1, invalidFrame: 0 },
      preroll: {
        maxMs: 3000,
        maxBytes: 96000,
        maxFrames: 300,
        pendingFrames: 0,
        pendingBytes: 0,
        enqueuedFrames: 2,
        enqueuedBytes: 1280,
        flushedFrames: 2,
        flushedBytes: 1280,
        droppedOverflowFrames: 0,
        droppedOverflowBytes: 0,
      },
    });
    assert.equal(diagnostics.host.moss.inputTranscript.revised, 3);
    assert.equal(diagnostics.host.moss.revisedAfterResponseCreatedLastMs, 250);
    assert.deepEqual(diagnostics.gateway.gaps, { gapsCount: 1, missingFrames: 2, maxGap: 2, lastGapAt: 99 });
    assert.deepEqual(diagnostics.gateway.arbitration, { switchCount: 3, lastSwitchAt: 2500, selectedConnectionId: 2 }, 'arbitration summary is persisted in diagnostics/<callId>.json');
    assert.deepEqual(diagnostics.host.connection, { attempted: 7, sentOk: 2, state: 'closed' });
    assert.equal(JSON.stringify(diagnostics).includes('最终修订'), false, 'diagnostics never contain transcript text');
    const callsJson = await readFile(path.join(dir, 'calls.json'), 'utf8');
    assert.equal(callsJson.includes('"diagnostics"'), false, 'M8: calls.json stays free of diagnostics payloads');
    // Re-open from disk: diagnostics and folded transcript survive a restart.
    const reopened = new JsonStore({ dataDir: dir });
    const reopenedCall = await reopened.getCall(callId);
    assert.equal(reopenedCall.diagnostics, undefined);
    assert.equal((await reopened.readCallDiagnostics(callId)).host.moss.revisedAfterResponseCreated, 1);
    assert.equal((await reopened.readTranscript(callId)).length, 4);
  } finally {
    off();
    try {
      await manager.dispose();
    } catch {
      /* ignore */
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: readTranscript folds turn-keyed lines by (role, turn) with newest revision winning; validation and diagnostics persistence', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-store-turn-'));
  try {
    let store = new JsonStore({ dataDir: dir });
    const call = await store.startCall({ callId: 'call-fold' });
    assert.equal(call.transcriptPath, 'transcripts/call-fold.jsonl');
    await store.appendTranscript('call-fold', { role: 'user', turn: '1', revision: 1, text: '短版', at: 100 });
    await store.appendTranscript('call-fold', { role: 'assistant', text: '助手回答', at: 101 });
    await store.appendTranscript('call-fold', { role: 'user', turn: '1', revision: 2, text: '修订后的长版', at: 100 });
    await store.appendTranscript('call-fold', { role: 'user', turn: '2', revision: 1, text: '另一句', at: 200 });
    await store.appendTranscript('call-fold', { role: 'user', text: '旧式无 turn', at: 300 });
    await store.appendTranscript('call-fold', { role: 'assistant', turn: '2', revision: 1, text: '助手也带 turn 的独立 key', at: 201 });
    // Legacy no-turn lines remain append-only even when texts/at repeat.
    await store.appendTranscript('call-fold', { role: 'user', text: '旧式无 turn', at: 300 });

    const folded = await store.readTranscript('call-fold');
    assert.deepEqual(
      folded.map((line) => [line.role, line.turn ?? null, line.text, line.revision ?? null, line.at]),
      [
        ['user', '1', '修订后的长版', 2, 100],
        ['assistant', null, '助手回答', null, 101],
        ['user', '2', '另一句', 1, 200],
        ['user', null, '旧式无 turn', null, 300],
        ['assistant', '2', '助手也带 turn 的独立 key', 1, 201],
        ['user', null, '旧式无 turn', null, 300],
      ],
      'turn lines fold in place (first position kept, newest revision wins); other role/turn pairs and no-turn lines are independent',
    );
    const raw = (await readFile(path.join(dir, 'transcripts', 'call-fold.jsonl'), 'utf8')).trim().split(/\r?\n/);
    assert.equal(raw.length, 7, 'append-only JSONL retains every revision line');

    await assert.rejects(store.appendTranscript('call-fold', { role: 'user', text: 'x', turn: 5 }), TypeError);
    await assert.rejects(store.appendTranscript('call-fold', { role: 'user', text: 'x', turn: '' }), TypeError);
    await assert.rejects(store.appendTranscript('call-fold', { role: 'user', text: 'x', turn: 't'.repeat(65) }), TypeError);
    await assert.rejects(store.appendTranscript('call-fold', { role: 'user', text: 'x', turn: '1', revision: -1 }), TypeError);
    await assert.rejects(store.appendTranscript('call-fold', { role: 'user', text: 'x', turn: '1', revision: 1.5 }), TypeError);

    const diagPayload = { schema: 'moss-concertante/call-diagnostics/v1', host: { uplink: { in: 2 } }, gateway: { gaps: { missingFrames: 1 } } };
    const updated = await store.updateCall('call-fold', { diagnostics: diagPayload });
    assert.equal(updated.diagnostics, undefined, 'M8: updateCall.diagnostics routes to the per-call file, not calls.json');
    assert.deepEqual(await store.readCallDiagnostics('call-fold'), diagPayload);
    assert.deepEqual(await store.writeCallDiagnostics('call-fold', { schema: 'v2', clientDiagnostics: { at: 5 } }), true);
    assert.deepEqual(await store.readCallDiagnostics('call-fold'), { schema: 'v2', clientDiagnostics: { at: 5 } });
    assert.equal(await store.writeCallDiagnostics('missing-call', { schema: 'v2' }), false);
    await assert.rejects(store.updateCall('call-fold', { diagnostics: 'nope' }), TypeError);
    await assert.rejects(store.writeCallDiagnostics('call-fold', { bad: 1n }), TypeError);
    // Reopen the store from disk: diagnostics survive in their own file.
    store = new JsonStore({ dataDir: dir });
    const reopened = await store.getCall('call-fold');
    assert.equal(reopened.diagnostics, undefined);
    assert.deepEqual(await store.readCallDiagnostics('call-fold'), { schema: 'v2', clientDiagnostics: { at: 5 } });
    assert.deepEqual(await store.readTranscript('call-fold'), folded);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('H4 manager lifecycle resets the global mute layer through the gateway handler (call start/end/failure) and RPC state follows', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-concertante-lifecycle-mute-'));
  const dsh = createMockDsh({ allowed: [], sessions: [] });
  const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
  const fake = createFakeCtx(quietLogger);
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  const manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger: quietLogger,
    createToolRegistry: () => dsh.tools,
  });
  const commands = [];
  manager.setConnectionMuteHandler((muted) => { commands.push(muted); });
  try {
    await manager.ensureReady();
    // Call start resets a mute layer left over from before the call.
    manager.setMuted(true);
    assert.equal(manager.isMuted(), true);
    assert.deepEqual(commands, [true]);
    const snap = await manager.startCall();
    assert.equal(snap.state, 'attached');
    assert.equal(manager.isMuted(), false, 'starting a call clears the global mute layer');
    assert.deepEqual(commands, [true, false], 'call start reset went through the gateway handler');
    assert.equal((await manager.getState()).muted, false);

    // Global mute during a live call, then normal call end: the handler must
    // receive false so a gateway connection that survives across calls is not
    // left dropping uplink while RPC state says unmuted.
    manager.setMuted(true);
    assert.equal(manager.isMuted(), true);
    await manager.stopCall();
    assert.equal(manager.isMuted(), false, 'ending a call clears the global mute layer');
    assert.deepEqual(commands, [true, false, true, false], 'call end reset went through the gateway handler');
    assert.equal((await manager.getState()).muted, false);

    // Failed call start also resets through the handler.
    manager.setMuted(true);
    const originalConnect = conn.connect.bind(conn);
    let failConnect = true;
    conn.connect = async (...args) => {
      if (failConnect) {
        failConnect = false;
        throw new Error('simulated connect failure');
      }
      return originalConnect(...args);
    };
    await assert.rejects(manager.startCall());
    assert.equal(manager.isMuted(), false, 'failed call start clears the global mute layer');
    assert.equal(commands.at(-1), false, 'failed call reset went through the gateway handler');
    assert.equal((await manager.getState()).muted, false);
  } finally {
    manager.setConnectionMuteHandler(null);
    await manager.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
