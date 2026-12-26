// P11b — real voice-uplink supplement to p11-e2e-smoke (second revision: full timeline + multi-turn).
//
// The synthetic ids injected in P11 (delegation id / function call id) are rejected by the real
// MOSS service (unknown_delegation_id / unknown_call_id). P11b feeds offline TTS speech through the
// plugin's OWN uplink path (GlobalVoiceManager.sendAudioFrame -> MossConnection.sendAudioFrame,
// raw PCM16 640B/20ms frames — exactly what the gateway/desktop client does) and records what the
// REAL service + REAL model do:
//   A. greeting (p3_hello.wav): does the real model respond to plugin-path audio at all?
//   B. task requests (p5_task.wav -> p7_task.wav -> p6_cancel.wav, each only if no real delegation yet):
//      does the real model create a real client delegation? If yes: real delegation id -> Host
//      TaskExecutor -> fake target turn -> progress/final appends -> real acks.
//   C. tool request (p11_sessions.wav, generated offline with the same SAPI voice): real dsh_sessions
//      function call -> handler -> function_call_output -> real echo -> response.create -> continuation.
//
// Fake DSH Host surface is the same as P11 (test/helpers/mock-dsh.mjs + fake credentials/llm).
// SECURITY: key from repo-root .env via lib.mjs getConfig(); never logged; artifacts scrubbed by literal + Bearer.
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, OUT_DIR as PROBE_OUT_DIR, getConfig, previewString, summarizeOutbound, nowIso, loadWavPcm16 } from './lib.mjs';
import { MossConnection } from '../../dist/moss/connection.js';
import { GlobalVoiceManager, MOSS_DEFAULT_MODEL } from '../../dist/manager.js';
import { JsonStore } from '../../dist/store.js';
import { DEFAULT_PROFILE, DEFAULT_SETTINGS } from '../../dist/types.js';
import { waitUntil, delay, createMockDsh } from '../../test/helpers/mock-dsh.mjs';

const OUT_ROOT = join(REPO_ROOT, 'out');
const ARTIFACT_NAME = 'p11b-voice-uplink';

let cfg;
try {
  cfg = getConfig();
} catch (error) {
  console.error('P11b skipped: no MOSS_LIVE_API_KEY in repo-root .env (real-service voice test requires the real key)');
  process.exit(2);
}
const apiKey = cfg.apiKey;
const mossUrl = cfg.url;
const mossModel = cfg.model || MOSS_DEFAULT_MODEL;

const T0 = Date.now();
const ms = () => Date.now() - T0;
const consoleLines = [];
const logs = [];
const out = { probe: 'P11b', title: '真实语音上行触发：模型回复 / 真实 delegation / 真实 concertante_voice_sessions 工具调用（全量时间线）', startedAt: nowIso(), config: { mossUrl, mossModel, transport: 'GlobalVoiceManager.sendAudioFrame -> MossConnection.sendAudioFrame (raw PCM16 640B/20ms frames)' }, evidence: { phases: [] }, checks: [], processIssues: [], warnings: [], fatal: null };

function scrubText(value) {
  let s = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  if (apiKey) s = s.split(apiKey).join('<redacted>');
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>');
  return s;
}
function safeJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(scrubText(JSON.stringify(value, (_k, v) => {
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (typeof v === 'bigint') return String(v);
      if (Buffer.isBuffer(v)) return `[buffer ${v.length}]`;
      if (ArrayBuffer.isView(v)) return `[binary ${v.byteLength}]`;
      return v;
    })));
  } catch { return scrubText(String(value)); }
}
function log(...args) {
  const line = scrubText(args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' '));
  consoleLines.push(`[${new Date().toISOString().slice(11, 23)} +${ms()}ms] ${line}`);
  console.log(line);
}
function makeLogger(tag) {
  const push = (level, message, meta) => {
    if (level === 'debug' && !process.env.P11_DEBUG) return;
    if (logs.length >= 4000) return;
    const entry = { ms: ms(), tag, level, message: scrubText(message instanceof Error ? message.message : typeof message === 'string' ? message : (() => { try { return JSON.stringify(message); } catch { return String(message); } })()) };
    if (meta !== undefined) entry.meta = safeJson(meta);
    logs.push(entry);
  };
  return { debug: (m, x) => push('debug', m, x), info: (m, x) => push('info', m, x), warn: (m, x) => push('warn', m, x), error: (m, x) => push('error', m, x) };
}
const mgrLogger = makeLogger('manager');
const mossLogger = makeLogger('moss');

function ensure(cond, message) { if (!cond) throw new Error(`ASSERT: ${message}`); }
function check(name, ok, detail) {
  out.checks.push({ name, ok: ok === true, detail: detail === undefined ? null : safeJson(detail) });
  log(`  check ${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  return ok === true;
}
async function waitFor(pred, timeoutMs, intervalMs = 40) { try { await waitUntil(pred, { timeoutMs, intervalMs }); return true; } catch { return false; } }

process.on('unhandledRejection', (reason) => { try { out.processIssues.push({ ms: ms(), kind: 'unhandledRejection', message: scrubText(reason?.stack ?? reason?.message ?? String(reason)) }); } catch { /* ignore */ } });
process.on('uncaughtException', (error) => { try { out.processIssues.push({ ms: ms(), kind: 'uncaughtException', message: scrubText(error?.stack ?? String(error)) }); } catch { /* ignore */ } });
process.on('warning', (warning) => { try { out.warnings.push({ ms: ms(), name: warning?.name ?? null, message: scrubText(warning?.message ?? String(warning)) }); } catch { /* ignore */ } });

const frames = [];
const outbound = [];
const events = [];
const audioOut = [];
const taskUpdates = [];
const promptScripts = [];
const dshScript = [];
const transcripts = [];
const state = { conn: null, configureCalls: [], toolSubmissions: [] };
const ASSISTANT_TEXT = '已按任务要求完成：计算结果为五；白名单会话为会话A-修复登录超时（s1）。[p11b-fake-result]';

function pendingSummary(pending) { return (pending ?? []).map((f) => ({ eventId: f.eventId, delegationId: f.delegationId, kind: f.kind, status: f.status, tries: f.tries, contentPreview: previewString(String(f.content ?? ''), 120) })); }
function summarizeTask(task) {
  if (!task) return null;
  return { taskId: task.taskId, delegationId: task.delegationId, targetSessionId: task.targetSessionId, targetTitle: task.targetTitle, objective: task.objective, status: task.status, rpcId: task.rpcId ?? null, turn: task.turn ?? null, result: task.result ?? null, uncertainty: task.uncertainty ?? null, progress: Array.isArray(task.progress) ? task.progress.map((p) => ({ at: p.at, source: p.source ?? null, text: previewString(String(p.text ?? ''), 300) })) : [] };
}
function describeOutbound(frame, socketId) {
  const base = { ms: ms(), socketId: socketId ?? null };
  const action = frame?.action ?? null;
  if (action === 'session.update') { const s = frame.session ?? {}; return { ...base, action, session: { keys: Object.keys(s), toolNames: Array.isArray(s.tools) ? s.tools.map((t) => t?.name ?? null) : null, reply_language: s.reply_language ?? null, idle_timeout_s: s.idle_timeout_s ?? null, wake_policy: s.wake_policy ?? null } }; }
  if (action === 'media.configure') return { ...base, action, frame: safeJson(frame) };
  if (typeof action === 'string' && action.endsWith('.append')) return { ...base, action, event_id: frame.event_id ?? null, delegation_id: frame.delegation_id ?? null, status: frame.status ?? null, chars: typeof frame.content === 'string' ? Array.from(frame.content).length : null, contentPreview: previewString(String(frame.content ?? ''), 200) };
  if (action === 'conversation.item.create') { const it = frame.item ?? {}; return { ...base, action, item: { type: it.type ?? null, call_id: it.call_id ?? null, outputChars: typeof it.output === 'string' ? it.output.length : null, outputPreview: previewString(String(it.output ?? ''), 500) } }; }
  if (action === 'response.create') return { ...base, action, response: frame.response ?? null };
  return { ...base, action, frame: summarizeOutbound(frame) };
}
function instrumentConnection(conn) {
  const origSend = conn.sendOnSocket.bind(conn);
  conn.sendOnSocket = (sock, frame) => { try { outbound.push(describeOutbound(frame, sock?.id ?? null)); } catch { /* ignore */ } return origSend(sock, frame); };
  const origSubmit = conn.submitToolResult.bind(conn);
  conn.submitToolResult = async (callId, output, opts) => {
    const entry = { ms: ms(), callId, outputChars: typeof output === 'string' ? output.length : 0, outputPreview: previewString(String(output ?? ''), 600), ok: null };
    state.toolSubmissions.push(entry);
    try { const r = await origSubmit(callId, output, opts); entry.doneMs = ms(); entry.ok = r?.ok === true; entry.reason = r?.reason ?? null; return r; }
    catch (e) { entry.doneMs = ms(); entry.ok = false; entry.reason = 'threw'; entry.error = scrubText(e?.message ?? String(e)); throw e; }
  };
  conn.on('frame', (frame) => {
    let data = frame?.data ?? null;
    try { const t = JSON.stringify(data); if (t && t.length > 1600) data = { _preview: t.slice(0, 1600), _chars: t.length }; } catch { data = { _unserializable: true }; }
    frames.push({ ms: ms(), action: frame?.action ?? null, data });
  });
  conn.on('state', (s) => events.push({ ms: ms(), kind: 'conn-state', state: s }));
  conn.on('error', (info) => events.push({ ms: ms(), kind: 'conn-error', info: safeJson(info) }));
  conn.on('fatal', (info) => events.push({ ms: ms(), kind: 'conn-fatal', info: safeJson(info) }));
  conn.on('session-attached', (info) => events.push({ ms: ms(), kind: 'session-attached', info: safeJson(info) }));
  conn.on('attached', (info) => events.push({ ms: ms(), kind: 'attached', info: safeJson(info) }));
  conn.on('reconnected', (info) => events.push({ ms: ms(), kind: 'reconnected', info: safeJson(info) }));
  conn.on('session-paused', (info) => events.push({ ms: ms(), kind: 'session-paused', info: safeJson(info) }));
  conn.on('session-resumed', (info) => events.push({ ms: ms(), kind: 'session-resumed', info: safeJson(info) }));
  conn.on('session-closed', (info) => events.push({ ms: ms(), kind: 'session-closed', info: safeJson(info) }));
  conn.on('append-acked', (p) => events.push({ ms: ms(), kind: 'append-acked', eventId: p?.eventId ?? null, delegationId: p?.delegationId ?? null, action: p?.action ?? null }));
  conn.on('append-rejected', (p) => events.push({ ms: ms(), kind: 'append-rejected', eventId: p?.eventId ?? null, code: p?.code ?? null, message: p?.message ?? null }));
  conn.on('append-timeout', (p) => events.push({ ms: ms(), kind: 'append-timeout', eventId: p?.eventId ?? null }));
  conn.on('function-call', (p) => events.push({ ms: ms(), kind: 'function-call', callId: p?.callId ?? null, name: p?.name ?? null, argumentsPreview: previewString(String(p?.arguments ?? ''), 300), responseId: p?.responseId ?? null }));
  conn.on('tool-output-created', (p) => events.push({ ms: ms(), kind: 'tool-output-created', callId: p?.callId ?? null }));
  conn.on('delegation-created', (p) => events.push({ ms: ms(), kind: 'delegation-created', delegationId: p?.delegationId ?? null, objectivePreview: previewString(String(p?.objective ?? ''), 240), purpose: p?.purpose ?? null }));
  conn.on('audio-context', (ctx) => events.push({ ms: ms(), kind: 'audio-context', chunkId: ctx?.chunkId ?? null, runId: ctx?.runId ?? null, turnId: ctx?.turnId ?? null, durationMs: ctx?.durationMs ?? null }));
  conn.on('audio-done', (p) => {
    events.push({ ms: ms(), kind: 'audio-done', runId: p?.runId ?? null, turnId: p?.turnId ?? null });
    if (p?.runId) { try { conn.sendPlaybackRunCompleted(String(p.runId), p.turnId !== undefined ? { turnId: String(p.turnId) } : {}); } catch { /* ignore */ } }
  });
  conn.on('audio-stop', (p) => events.push({ ms: ms(), kind: 'audio-stop', runId: p?.runId ?? null, reason: p?.reason ?? null }));
  conn.on('audio', (chunk) => {
    const buf = Buffer.isBuffer(chunk?.data) ? chunk.data : Buffer.from(chunk?.data ?? []);
    events.push({ ms: ms(), kind: 'audio', bytes: buf.length, sampleRate: chunk?.sampleRate ?? null, chunkId: chunk?.chunkId ?? null, runId: chunk?.runId ?? null, turnId: chunk?.turnId ?? null, durationMs: chunk?.durationMs ?? null });
    if (chunk?.chunkId) { try { conn.sendPlaybackCompleted(String(chunk.chunkId), { ...(chunk.runId !== undefined ? { runId: String(chunk.runId) } : {}), ...(chunk.turnId !== undefined ? { turnId: String(chunk.turnId) } : {}) }); } catch { /* ignore */ } }
  });
  const origConfigure = conn.configure.bind(conn);
  conn.configure = async (options) => {
    const entry = { seq: state.configureCalls.length + 1, startMs: ms(), ok: null, toolsSent: Array.isArray(options?.tools) ? options.tools.map((t) => t?.name ?? null) : null };
    state.configureCalls.push(entry);
    try { const result = await origConfigure(options); entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = true; entry.result = { updatedSession: result?.updatedSession === true, sessionUpdatedTools: result?.sessionUpdated?.tools ?? null, mediaOutputSampleRate: result?.media?.outputSampleRate ?? null }; return result; }
    catch (e) { entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = false; entry.error = { code: e?.code ?? null, message: scrubText(e?.message ?? String(e)) }; throw e; }
  };
}

function createFakeCtx(dsh, credentialsMap) {
  const listeners = new Map();
  const credentials = {
    async resolve(ref) { const value = credentialsMap.get(String(ref)); return value === undefined ? undefined : { value, source: 'file' }; },
    async set(ref, value) { credentialsMap.set(String(ref), value); },
    async unset(ref) { credentialsMap.delete(String(ref)); },
    async describe(ref) { return credentialsMap.has(String(ref)) ? { configured: true, source: 'file', writable: true, masked: '••••' } : { configured: false, writable: true }; },
  };
  const ctx = {
    sessionController: dsh.sessions, workspaceRegistry: dsh.workspaceRegistry, sessionQuery: dsh.titles, tools: dsh.tools, agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [], stream: () => { throw new Error('p11b: fake llm not configured'); } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-1' }) },
    credentials,
    connection: { rpc: { handle() { return () => {}; } } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(event, handler) { const list = listeners.get(event) ?? []; list.push(handler); listeners.set(event, list); return () => { const cur = listeners.get(event); if (!cur) return; const i = cur.indexOf(handler); if (i >= 0) cur.splice(i, 1); }; },
    get() { return undefined; }, effect(fn) { fn(); return () => {}; }, fiber: {},
  };
  return { ctx };
}

function frameClientEventId(frame) { const d = frame?.data ?? {}; return d?.error?.client_event_id ?? d?.client_event_id ?? null; }
function appendOutcomeOf(o) {
  const ackAction = typeof o.action === 'string' ? o.action.replace(/\.append$/, '.appended') : '';
  const ack = frames.find((f) => f.ms >= o.ms && f.action === ackAction && f.data?.client_event_id === o.event_id);
  const rej = frames.find((f) => f.ms >= o.ms && f.action === 'error' && frameClientEventId(f) === o.event_id);
  if (ack) return { outcome: 'acked', ackMs: ack.ms, rttMs: ack.ms - o.ms };
  if (rej) return { outcome: 'rejected', ackMs: rej.ms, rttMs: rej.ms - o.ms, rejectCode: rej.data?.error?.code ?? rej.data?.code ?? null };
  const evAck = events.find((e) => e.kind === 'append-acked' && e.ms >= o.ms && e.eventId === o.event_id);
  if (evAck) return { outcome: 'acked', ackMs: evAck.ms, rttMs: evAck.ms - o.ms };
  return { outcome: 'pending' };
}
function correlateAppends() {
  return outbound.filter((o) => typeof o.action === 'string' && o.action.endsWith('.append')).map((o) => ({ ms: o.ms, action: o.action, event_id: o.event_id, delegation_id: o.delegation_id, status: o.status, contentPreview: o.contentPreview, ...appendOutcomeOf(o) }));
}
async function waitForTask(delegationId, timeoutMs) {
  const end = Date.now() + timeoutMs; let last = null;
  for (;;) {
    try { const list = await store.list(); const found = list.find((t) => t.delegationId === delegationId); if (found) { last = found; if (['completed', 'failed', 'cancelled', 'ambiguous'].includes(found.status)) return found; } } catch { /* busy */ }
    if (Date.now() >= end) return last;
    await delay(40);
  }
}
async function waitForAppendResolution(ids, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const appends = correlateAppends().filter((a) => ids.includes(a.delegation_id));
    if (appends.length > 0 && appends.every((a) => a.outcome !== 'pending')) return appends;
    if (Date.now() >= end) return appends;
    await delay(60);
  }
}
/** Wait until no new non-audio frame / outbound frame / function-call / audio chunk arrives for quietMs (bounded). */
async function waitQuiet(tStart, quietMs = 2500, maxMs = 22000) {
  const start = Date.now();
  let lastCount = -1;
  let lastChange = Date.now();
  for (;;) {
    const count = frames.filter((f) => f.ms >= tStart && f.action !== 'response.audio.context').length
      + outbound.filter((o) => o.ms >= tStart).length
      + events.filter((e) => e.ms >= tStart && ['function-call', 'tool-output-created', 'delegation-created', 'audio'].includes(e.kind)).length;
    if (count !== lastCount) { lastCount = count; lastChange = Date.now(); }
    if (Date.now() - lastChange >= quietMs) return { result: 'quiet', waitedMs: Date.now() - start, activity: count };
    if (Date.now() - start >= maxMs) return { result: 'maxwait', waitedMs: Date.now() - start, activity: count };
    await delay(100);
  }
}

let store = null;
let manager = null;
let dataDir = null;
let dsh = null;

async function streamWav(wavName, note) {
  const pcm = loadWavPcm16(join(PROBE_OUT_DIR, 'audio', `${wavName}.wav`));
  const frameBytes = 640;
  const total = Math.floor(pcm.length / frameBytes);
  const rec = { wav: wavName, note, startedAt: nowIso(), startMs: ms(), pcmBytes: pcm.length, audioDurationMs: Math.round(pcm.length / 2 / 16000 * 1000), frames: 0, accepted: 0, rejected: 0 };
  for (let i = 0; i < total; i++) {
    const ok = manager.sendAudioFrame(pcm.subarray(i * frameBytes, (i + 1) * frameBytes));
    rec.frames++;
    if (ok) rec.accepted++; else rec.rejected++;
    const wait = rec.startMs + (i + 1) * 20 - ms();
    if (wait > 0) await delay(wait);
  }
  rec.endMs = ms(); rec.streamMs = rec.endMs - rec.startMs;
  log(`  streamed ${wavName}: ${rec.frames} frames, accepted=${rec.accepted}, rejected=${rec.rejected}, ${rec.streamMs}ms`);
  return rec;
}
function transcriptTexts(startMs) {
  return {
    input: frames.filter((f) => f.ms >= startMs && typeof f.action === 'string' && /^input\.transcript\./.test(f.action)).map((f) => ({ ms: f.ms, action: f.action, text: f.data?.text ?? null })),
    output: frames.filter((f) => f.ms >= startMs && typeof f.action === 'string' && /^output\.transcript\./.test(f.action)).map((f) => ({ ms: f.ms, action: f.action, text: f.data?.text ?? null })),
  };
}
function finalOutput(startMs = 0) {
  const list = frames.filter((f) => f.ms >= startMs && f.action === 'output.transcript.done' && typeof f.data?.text === 'string');
  return list.length > 0 ? list[list.length - 1].data.text : null;
}
function audioEvidence(startMs) {
  const chunks = events.filter((e) => e.kind === 'audio' && e.ms >= startMs);
  const mgr = audioOut.filter((c) => c.ms >= startMs);
  return {
    binaryChunks: chunks.length,
    totalBytes: chunks.reduce((n, c) => n + (c.bytes ?? 0), 0),
    sampleRates: [...new Set(chunks.map((c) => c.sampleRate))],
    firstChunks: chunks.slice(0, 3),
    managerAudioOutCount: mgr.length,
    managerSampleRates: [...new Set(mgr.map((c) => c.sampleRate))],
    managerAudioOut: mgr.slice(0, 8),
    audioContexts: events.filter((e) => e.kind === 'audio-context' && e.ms >= startMs).slice(0, 4),
  };
}
function callDetails() {
  return events.filter((e) => e.kind === 'function-call').map((fc) => {
    const sub = state.toolSubmissions.find((s) => s.callId === fc.callId) ?? null;
    const itemCreate = outbound.find((o) => o.action === 'conversation.item.create' && o.item?.call_id === fc.callId) ?? null;
    const echo = frames.find((f) => f.action === 'conversation.item.created' && f.data?.item?.call_id === fc.callId) ?? null;
    const respCreate = outbound.find((o) => o.action === 'response.create' && Array.isArray(o.response?.call_ids) && o.response.call_ids.includes(fc.callId)) ?? null;
    return { ms: fc.ms, name: fc.name, callId: fc.callId, argumentsPreview: fc.argumentsPreview, submission: sub, itemCreateMs: itemCreate?.ms ?? null, itemCreateOutputPreview: itemCreate?.item?.outputPreview ?? null, echoMs: echo?.ms ?? null, responseCreateMs: respCreate?.ms ?? null };
  });
}
function framesIn(startMs) {
  return frames.filter((f) => f.ms >= startMs && f.action !== 'response.audio.context').map((f) => ({ ms: f.ms, action: f.action, dataPreview: JSON.stringify(f.data).slice(0, 260) }));
}

/** Stream one TTS prompt, wait for the whole assistant turn to finish, return a phase record. */
async function promptPhase(id, wav, note, { firstActivityMs = 18000, quietMs = 2500, maxTurnMs = 26000 } = {}) {
  log(`\n=== ${id}: ${wav}.wav — ${note}`);
  const t = ms();
  const stream = await streamWav(wav, note);
  const active = await waitFor(() => frames.some((f) => f.ms >= t && ['response.created', 'input.transcript.done', 'session.delegation.created'].includes(f.action)) || events.some((e) => e.ms >= t && e.kind === 'function-call'), firstActivityMs);
  const quiet = await waitQuiet(t, quietMs, maxTurnMs);
  const phase = {
    id, wav, note, startedAtMs: t, streamMs: stream.streamMs, stream,
    activitySeen: active, quiet,
    inputTranscripts: transcriptTexts(t).input.filter((x) => x.action === 'input.transcript.done'),
    finalOutput: finalOutput(t),
    functionCalls: callDetails().filter((c) => c.ms >= t),
    delegationFrames: frames.filter((f) => f.ms >= t && f.action === 'session.delegation.created').map((f) => ({ ms: f.ms, data: f.data })),
    audio: audioEvidence(t),
    errors: frames.filter((f) => f.ms >= t && f.action === 'error').map((f) => ({ ms: f.ms, data: f.data })),
  };
  log(`  ${id}: activity=${active} quiet=${quiet.result} after ${quiet.waitedMs}ms; calls=${phase.functionCalls.map((c) => c.name).join(',') || '∅'}; delegations=${phase.delegationFrames.length}; output=${JSON.stringify(previewString(String(phase.finalOutput ?? ''), 200))}`);
  out.evidence.phases.push(phase);
  return phase;
}

const delegations = [];

async function handleDelegation(phase) {
  const dlgFrame = phase.delegationFrames[0] ?? null;
  if (!dlgFrame) return null;
  const dlgId = dlgFrame.data?.delegation?.id ?? null;
  log(`  REAL delegation created: id=${dlgId} objective=${JSON.stringify(dlgFrame.data?.objective)} (+${dlgFrame.ms - phase.startedAtMs}ms after stream start)`);
  const task = dlgId ? await waitForTask(dlgId, 15000) : null;
  await delay(500);
  const appends = dlgId ? await waitForAppendResolution([dlgId], 9000) : [];
  const tAfter = ms();
  const quiet = await waitQuiet(tAfter, 2500, 18000);
  const pending = await store.pendingAll();
  const rec = {
    phaseId: phase.id, delegationId: dlgId, objective: dlgFrame.data?.objective ?? null, frameMs: dlgFrame.ms, task: summarizeTask(task),
    promptScripts: promptScripts.slice(-2), dshScript: dshScript.slice(-4), appends,
    outboxPendingAfter: pendingSummary(pending), taskUpdates: taskUpdates.filter((u) => u.delegationId === dlgId),
    followupQuiet: quiet, followupOutput: finalOutput(tAfter), followupAudio: audioEvidence(tAfter),
    framesAfterDelegation: frames.filter((f) => f.ms >= dlgFrame.ms && f.action !== 'response.audio.context').slice(-24).map((f) => ({ ms: f.ms, action: f.action, dataPreview: JSON.stringify(f.data).slice(0, 240) })),
    errors: frames.filter((f) => f.ms >= phase.startedAtMs && f.action === 'error').map((f) => ({ ms: f.ms, data: f.data })),
  };
  delegations.push(rec);
  return rec;
}

try {
  dataDir = await mkdtemp(join(tmpdir(), 'moss-concertante-p11b-'));
  store = new JsonStore({ dataDir });
  await store.saveSettings({ ...DEFAULT_SETTINGS, allowedSessionIds: ['s1'], profile: { ...DEFAULT_PROFILE }, timelineReceipts: false });
  dsh = createMockDsh({
    allowed: ['s1'], snapshots: { s1: '会话A-修复登录超时', s2: '会话B-写周报' },
    sessions: [{ sessionId: 's1', title: '会话A-修复登录超时', cwd: 'D:\\work\\alpha', updatedAt: 1001 }, { sessionId: 's2', title: '会话B-写周报', cwd: 'D:\\work\\alpha', updatedAt: 1002 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
  });
  const credentialsMap = new Map([['MOSS_LIVE_API_KEY', apiKey]]);
  const fake = createFakeCtx(dsh, credentialsMap);
  dsh.onPrompt(({ sessionId, requestId, text }) => {
    promptScripts.push({ ms: ms(), sessionId, requestId, textPreview: previewString(String(text ?? ''), 500), textChars: String(text ?? '').length });
    void (async () => {
      try {
        const turn = dsh.startTurn(sessionId, { rpcId: requestId, text: text ?? '' });
        dsh.userMessage(sessionId, { rpcId: requestId, text: text ?? '' });
        const agent = dsh.agent(sessionId);
        let progressToolVisible = false;
        try { await waitUntil(() => dsh.tools.isVisible(agent, 'concertante_backend_report_progress'), { timeoutMs: 1500, intervalMs: 10 }); progressToolVisible = true; } catch { progressToolVisible = false; }
        if (progressToolVisible) {
          const pr = await dsh.tools.invoke(agent, 'concertante_backend_report_progress', { text: '正在处理语音派发的任务' });
          dshScript.push({ ms: ms(), kind: 'concertante_backend_report_progress', ok: pr?.ok === true });
        }
        await delay(250);
        dsh.assistantMessage(sessionId, { turn, text: ASSISTANT_TEXT });
        dsh.endTurn(sessionId, { turn });
        dshScript.push({ ms: ms(), kind: 'turn-completed', sessionId, requestId, turn, progressToolVisible });
      } catch (error) { dshScript.push({ ms: ms(), kind: 'script-error', message: scrubText(error?.stack ?? String(error)) }); }
    })();
  });
  manager = new GlobalVoiceManager({
    ctx: fake.ctx, store, mossUrl, mossModel, logger: mgrLogger, mossLogger,
    createToolRegistry: () => dsh.tools,
    executorOptions: { pickupGraceMs: 15, pollIntervalMs: 5, catchUpTimeoutMs: 400, cancelGraceMs: 100, waitTimeoutMs: 8000 },
    connectionFactory: (connOptions) => { const conn = new MossConnection(connOptions); state.conn = conn; instrumentConnection(conn); return conn; },
    now: Date.now,
  });
  await manager.ensureReady();
  manager.onStateChange((s) => events.push({ ms: ms(), kind: 'mgr-state', state: s }));
  manager.onAudioOut((chunk) => audioOut.push({ ms: ms(), sampleRate: chunk?.sampleRate ?? null, bytes: chunk?.data?.length ?? null, chunkId: chunk?.chunkId ?? null, runId: chunk?.runId ?? null, last: chunk?.last === true }));
  manager.onTranscript((line) => transcripts.push({ ms: ms(), role: line?.role ?? null, textPreview: previewString(String(line?.text ?? ''), 300) }));
  manager.delegation.on('task-updated', (task) => taskUpdates.push({ ms: ms(), taskId: task?.taskId ?? null, delegationId: task?.delegationId ?? null, status: task?.status ?? null }));
  await manager.setCurrentTarget('s1');

  const snap = await manager.startCall();
  ensure(manager.configuredConn === state.conn, 'startCall did not configure the real connection');
  log(`startCall ok: state=${snap.state} session=${snap.sessionId} configure=${state.configureCalls[0]?.ms}ms`);
  out.evidence.start = { snapshot: safeJson(snap), configure: state.configureCalls[0] ?? null, outputSampleRate: state.conn.outputSampleRate };

  // ---------------- Phase A: greeting over the plugin's real uplink path ----------------
  const phaseA = await promptPhase('A_greeting', 'p3_hello', 'greeting TTS via manager.sendAudioFrame (raw PCM16; plugin sends no mic_state / media.mode)');
  check('voice.greeting.uplink-frames-accepted', phaseA.stream.accepted === phaseA.stream.frames && phaseA.stream.frames > 0, `${phaseA.stream.accepted}/${phaseA.stream.frames} frames accepted`);
  check('voice.greeting.model-responded', Boolean(phaseA.finalOutput) || phaseA.audio.binaryChunks > 0, `finalOutput=${JSON.stringify(previewString(String(phaseA.finalOutput ?? ''), 120))}`);
  check('voice.plugin-does-not-send-mic_state', !outbound.some((o) => o.action === 'mic_state'), 'outbound has no mic_state (plugin behaviour as shipped)');
  check('voice.plugin-does-not-send-media.mode', !outbound.some((o) => o.action === 'media.mode'), 'outbound has no media.mode (plugin behaviour as shipped)');
  check('voice.audio.downlink-labels-24000', phaseA.audio.binaryChunks > 0 && phaseA.audio.sampleRates.length === 1 && phaseA.audio.sampleRates[0] === 24000, `chunks=${phaseA.audio.binaryChunks} bytes=${phaseA.audio.totalBytes} connLabels=${JSON.stringify(phaseA.audio.sampleRates)} managerLabels=${JSON.stringify(phaseA.audio.managerSampleRates)}`);

  // ---------------- Phase B: task requests until the real model creates a real delegation ----------------
  const taskPhases = [
    ['B1_task', 'p5_task', '帮我派发一个后台任务，计算二加三等于多少，然后把结果告诉我。'],
    ['B2_task', 'p7_task', '帮我派发一个后台任务，写一首关于春天的短诗。'],
    ['B3_task', 'p6_cancel', '帮我派发一个后台任务，慢慢从一数到一百。'],
  ];
  for (const [id, wav, text] of taskPhases) {
    if (delegations.length > 0) break;
    const phase = await promptPhase(id, wav, text, { firstActivityMs: 18000, quietMs: 2500, maxTurnMs: 30000 });
    if (phase.delegationFrames.length > 0) await handleDelegation(phase);
  }
  out.evidence.delegations = delegations;
  const realDelegation = delegations[0] ?? null;
  if (realDelegation) {
    const task = realDelegation.task;
    const appends = realDelegation.appends;
    check('voice.delegation.real-server-created', Boolean(realDelegation.delegationId), `phase=${realDelegation.phaseId} delegationId=${realDelegation.delegationId} objective=${previewString(String(realDelegation.objective ?? ''), 100)}`);
    check('voice.delegation.executor-completed', task?.status === 'completed', `task.status=${task?.status ?? 'missing'} target=${task?.targetSessionId ?? '-'}`);
    check('voice.delegation.result-from-fake-target', typeof task?.result === 'string' && task.result.includes('p11b-fake-result'), previewString(String(task?.result ?? ''), 140));
    check('voice.delegation.progress-from-concertante_backend_report_progress', Array.isArray(task?.progress) && task.progress.some((p) => String(p.text).includes('正在处理语音派发的任务')), `progress entries=${task?.progress?.length ?? 0}`);
    check('voice.delegation.progress-append-sent', appends.some((a) => a.status === 'in_progress'), appends.filter((a) => a.status === 'in_progress').map((a) => `${a.outcome}${a.rejectCode ? '(' + a.rejectCode + ')' : ''}@${a.rttMs ?? '-'}ms`).join(','));
    check('voice.delegation.final-append-sent', appends.some((a) => a.status === 'completed' && a.contentPreview.includes('p11b-fake-result')), appends.filter((a) => a.status === 'completed').map((a) => `${a.outcome}${a.rejectCode ? '(' + a.rejectCode + ')' : ''}@${a.rttMs ?? '-'}ms`).join(','));
    const ackedAll = appends.length > 0 && appends.every((a) => a.outcome === 'acked');
    check('voice.delegation.all-appends-acked', ackedAll, appends.map((a) => `${a.status}:${a.outcome}${a.rejectCode ? '(' + a.rejectCode + ')' : ''} rtt=${a.rttMs ?? '-'}ms`).join(' | '));
    check('voice.delegation.outbox-empty', realDelegation.outboxPendingAfter.length === 0, `pending=${realDelegation.outboxPendingAfter.length}`);
    if (realDelegation.followupAudio?.binaryChunks > 0) check('voice.delegation.followup-audio-24000', realDelegation.followupAudio.sampleRates.every((r) => r === 24000), `chunks=${realDelegation.followupAudio.binaryChunks} sampleRates=${JSON.stringify(realDelegation.followupAudio.sampleRates)}`);
  } else {
    check('voice.delegation.real-server-created', false, `no session.delegation.created after ${taskPhases.length} task TTS prompts (${taskPhases.map((p) => p[1]).join(', ')}); transcripts: ${JSON.stringify(out.evidence.phases.filter((p) => p.id.startsWith('B')).map((p) => ({ phase: p.id, user: p.inputTranscripts.map((x) => x.text).join(' '), assistant: p.finalOutput })))}`);
  }

  // ---------------- Phase C: real dsh_sessions function call via TTS ----------------
  const phaseC = await promptPhase('C_tool', 'p11_sessions', '请调用 concertante_voice_sessions 工具，列出当前白名单里的所有会话。', { firstActivityMs: 18000, quietMs: 2500, maxTurnMs: 28000 });
  const calls = callDetails();
  const toolCall = calls.find((c) => c.ms >= phaseC.startedAtMs) ?? calls.find((c) => c.name === 'concertante_voice_sessions') ?? null;
  out.evidence.functionCalls = calls;
  out.evidence.tool = { phase: phaseC, toolCall, allFunctionCalls: calls };
  check('voice.tool.real-function-call-received', calls.length > 0, calls.map((c) => `${c.ms}:${c.name}(${c.callId})`).join(', ') || 'none');
  if (toolCall) {
    const sub = toolCall.submission;
    const output = sub?.outputPreview ?? toolCall.itemCreateOutputPreview ?? '';
    check('voice.tool.concertante_voice_sessions-executed-and-whitelisted', Boolean(sub) && /"sessionId"\s*:\s*"s1"/.test(output) && !/"sessionId"\s*:\s*"s2"/.test(output), sub ? `outputChars=${sub.outputChars} preview=${previewString(output, 140)}` : 'no submitToolResult for a real call');
    check('voice.tool.function_call_output-sent', toolCall.itemCreateMs !== null, `itemCreateMs=${toolCall.itemCreateMs}`);
    check('voice.tool.conversation.item.created-echo', toolCall.echoMs !== null, `callId=${toolCall.callId} echoMs=${toolCall.echoMs}`);
    check('voice.tool.response.create-sent', toolCall.responseCreateMs !== null, `responseCreateMs=${toolCall.responseCreateMs}`);
    check('voice.tool.submitToolResult-ok', sub?.ok === true, sub ? `ok=${sub.ok} reason=${sub.reason ?? '-'} doneMs=${sub.doneMs ?? '-'}` : 'missing');
    const cAudio = audioEvidence(phaseC.startedAtMs);
    if (cAudio.binaryChunks > 0) check('voice.tool.followup-audio-labels-24000', cAudio.sampleRates.every((r) => r === 24000), `chunks=${cAudio.binaryChunks} sampleRates=${JSON.stringify(cAudio.sampleRates)}`);
  }

  // ---------------- stop ----------------
  const stopResult = await manager.stopCall();
  out.evidence.stop = safeJson(stopResult);
  log(`stopCall: ${JSON.stringify(stopResult)}`);
  check('stop.graceful', stopResult?.stopped === true && stopResult?.graceful === true && stopResult?.sessionClosed === true, JSON.stringify({ stopped: stopResult?.stopped, graceful: stopResult?.graceful, forced: stopResult?.forced }));
} catch (error) {
  out.fatal = { ms: ms(), name: error?.name ?? null, message: scrubText(error?.message ?? String(error)), stack: scrubText(String(error?.stack ?? '').split('\n').slice(0, 8).join('\n')) };
  log('FATAL', out.fatal.message);
  try { if (manager && manager.isCallLive()) out.fallbackStop = safeJson(await manager.stopCall()); } catch { /* ignore */ }
} finally {
  try { if (manager) { const t = ms(); await manager.dispose(); out.dispose = { ok: true, ms: ms() - t }; } } catch (error) { out.dispose = { ok: false, error: scrubText(error?.message ?? String(error)) }; }
  try { if (store) await store.dispose(); } catch { /* ignore */ }
}

out.endedAt = nowIso();
out.totalMs = ms();
out.logs = logs;
out.functionCalls = callDetails();
out.delegations = delegations;
out.transcripts = transcripts;
out.timeline = {
  frames: frames.map((f) => (f.action === 'response.audio.context' ? { ms: f.ms, action: f.action } : f)),
  outbound,
  events,
};
out.summary = {
  fatal: out.fatal ? out.fatal.message : null,
  totalMs: out.totalMs,
  checksPassed: out.checks.filter((c) => c.ok).length,
  checksFailed: out.checks.filter((c) => !c.ok).map((c) => ({ name: c.name, detail: c.detail })),
  keyEvidence: {
    start: out.evidence.start ? { state: out.evidence.start.snapshot?.state ?? null, configureMs: out.evidence.start.configure?.ms ?? null, outputSampleRate: out.evidence.start.outputSampleRate ?? null } : null,
    phases: out.evidence.phases.map((p) => ({ id: p.id, wav: p.wav, streamMs: p.streamMs, activitySeen: p.activitySeen, quiet: p.quiet?.result ?? null, user: p.inputTranscripts.map((x) => x.text).join(' '), finalOutput: p.finalOutput, functionCalls: p.functionCalls.map((c) => c.name), delegations: p.delegationFrames.map((d) => d.data?.delegation?.id ?? null), audioChunks: p.audio?.binaryChunks ?? 0, audioSampleRates: p.audio?.sampleRates ?? [], errors: p.errors ?? [] })),
    functionCalls: out.functionCalls.map((c) => ({ ms: c.ms, name: c.name, callId: c.callId, args: c.argumentsPreview, submissionOk: c.submission?.ok ?? null, submissionReason: c.submission?.reason ?? null, submissionOutputChars: c.submission?.outputChars ?? null, submissionOutputPreview: c.submission?.outputPreview ?? null, itemCreateMs: c.itemCreateMs, echoMs: c.echoMs, responseCreateMs: c.responseCreateMs })),
    delegations: delegations.map((d) => ({ phaseId: d.phaseId, delegationId: d.delegationId, objective: d.objective, frameMs: d.frameMs, taskStatus: d.task?.status ?? null, taskResult: d.task?.result ?? null, appends: (d.appends ?? []).map((a) => ({ action: a.action, status: a.status, outcome: a.outcome, rttMs: a.rttMs ?? null, rejectCode: a.rejectCode ?? null, contentPreview: a.contentPreview })), outboxPending: (d.outboxPendingAfter ?? []).length, followupOutput: d.followupOutput ?? null, followupAudioChunks: d.followupAudio?.binaryChunks ?? 0, followupSampleRates: d.followupAudio?.sampleRates ?? [] })),
    audioTotals: { binaryChunks: events.filter((e) => e.kind === 'audio').length, sampleRates: [...new Set(events.filter((e) => e.kind === 'audio').map((e) => e.sampleRate))], managerAudioOutCount: audioOut.length, managerSampleRates: [...new Set(audioOut.map((c) => c.sampleRate))] },
    stop: out.evidence.stop ?? null,
  },
  processIssues: out.processIssues,
  warnings: out.warnings,
  dispose: out.dispose ?? null,
};

out.logLines = consoleLines.slice();
let raw = '';
try { raw = JSON.stringify(out); } catch { raw = ''; }
out.summary.secretScan = {
  apiKeyLiteralInRaw: raw.includes(apiKey),
  bearerValueInRaw: /Bearer\s+(?!<redacted>)[A-Za-z0-9._~+/=-]+/.test(raw),
  rawScannedBeforeScrubbing: true,
};
function serialiseSafe(value) {
  let text = JSON.stringify(value, null, 2);
  if (apiKey) text = text.split(apiKey).join('<redacted>');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer <redacted>');
  return text;
}
const jsonText = serialiseSafe(out);
mkdirSync(OUT_ROOT, { recursive: true });
const written = [];
for (const dir of [OUT_ROOT, PROBE_OUT_DIR]) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  try {
    const jsonPath = join(dir, `${ARTIFACT_NAME}.json`);
    writeFileSync(jsonPath, jsonText, 'utf8');
    writeFileSync(join(dir, `${ARTIFACT_NAME}.log`), `${scrubText(consoleLines.join('\n'))}\n`, 'utf8');
    written.push(jsonPath);
  } catch (error) { console.error('write failed in', dir, error?.message ?? error); }
}
try { if (dataDir) await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {}); } catch { /* ignore */ }

log('\n===== P11b SUMMARY =====');
log(`totalMs=${out.totalMs} checks: ${out.summary.checksPassed} passed, ${out.summary.checksFailed.length} failed${out.summary.checksFailed.length ? ' → ' + out.summary.checksFailed.map((c) => c.name).join(', ') : ''}`);
log(`keyEvidence: ${JSON.stringify(out.summary.keyEvidence)}`);
log(`secretScan: ${JSON.stringify(out.summary.secretScan)}`);
log(`artifacts: ${written.join(' | ')}`);
const finalLogText = `${scrubText(consoleLines.join('\n'))}\n`;
for (const dir of [OUT_ROOT, PROBE_OUT_DIR]) { try { writeFileSync(join(dir, `${ARTIFACT_NAME}.log`), finalLogText, 'utf8'); } catch { /* ignore */ } }
process.exit(out.fatal ? 1 : 0);
