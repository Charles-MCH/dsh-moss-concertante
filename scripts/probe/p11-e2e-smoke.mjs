// P11 — local end-to-end smoke test of the installed plugin's OWN dist classes against the REAL MOSS service.
//
// What is real:
//   - dist/manager.js GlobalVoiceManager (startCall/stopCall/dispose + credential tools)
//     which internally constructs the real dist/delegation/manager.js DelegationStateManager,
//     dist/executor/task-executor.js TaskExecutor, dist/sessions/tools.js foreground tools
//     and dist/store.js JsonStore (temp data directory).
//   - dist/moss/connection.js MossConnection on the real wss://api.mosi.cn/v1/realtime
//     (memory_scope=user, delegation=client, full profile configure).
//   - the MOSS API key is read from the repo-root .env via lib.mjs getConfig() and never logged.
//
// What is fake:
//   - the DSH Host surface (test/helpers/mock-dsh.mjs): sessionController / workspaceRegistry /
//     sessionQuery / agents / tools registries + fake credentials resolver + fake llm.
//   - "MOSS dispatch": the real service only creates a delegation after a spoken request, so the
//     `session.delegation.created` frame (and the foreground function-call frame) is injected into
//     the REAL connection's own inbound handler (conn.onSocketMessage). Resulting appends /
//     conversation.item.create / response.create go over the real socket and are answered by MOSS.
//
// SECURITY: apiKey is only ever held in memory; every artifact/log goes through scrubText() and a
// raw-vs-written secret scan is recorded in summary.secretScan. Never prints .env contents.
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { REPO_ROOT, OUT_DIR as PROBE_OUT_DIR, getConfig, previewString, summarizeOutbound, nowIso } from './lib.mjs';
import { MossConnection } from '../../dist/moss/connection.js';
import { GlobalVoiceManager, MOSS_DEFAULT_MODEL } from '../../dist/manager.js';
import { JsonStore } from '../../dist/store.js';
import { DelegationStateManager } from '../../dist/delegation/manager.js';
import { TaskExecutor } from '../../dist/executor/task-executor.js';
import { foregroundToolSchemas, FOREGROUND_TOOLS } from '../../dist/sessions/tools.js';
import { DEFAULT_PROFILE, DEFAULT_SETTINGS } from '../../dist/types.js';
import { waitUntil, delay, createMockDsh } from '../../test/helpers/mock-dsh.mjs';
import {
  CREDENTIAL_REFUSAL_TEXT,
  CREDENTIAL_WAITING_MESSAGE,
  VOICE_GET_CREDENTIAL_TOOL_NAME,
  VOICE_REQUEST_CREDENTIAL_TOOL_NAME,
} from '../../dist/credentials/tools.js';

const FAKE_CRED_REF = 'GITHUB_TOKEN';
const FAKE_CRED_VALUE = 'p11-fake-credential-plaintext-7c1d9e2b';
const OUT_ROOT = join(REPO_ROOT, 'out');
const ARTIFACT_NAME = 'p11-e2e-smoke';

/* -------------------------------------------------------------------------- */
/* Mode / config (never print the key)                                        */
/* -------------------------------------------------------------------------- */
let mode = 'real';
let cfg = null;
let mockServer = null;
let apiKey = '';
let mossUrl = '';
let mossModel = MOSS_DEFAULT_MODEL;
try {
  cfg = getConfig();
  apiKey = cfg.apiKey;
  mossUrl = cfg.url;
  mossModel = cfg.model || MOSS_DEFAULT_MODEL;
} catch (error) {
  mode = 'mock';
  const { startMockMoss } = await import('../../test/helpers/mock-moss-server.mjs');
  apiKey = 'sk-p11-mock-key-not-a-real-credential';
  mockServer = await startMockMoss({ port: 0, apiKey });
  mossUrl = mockServer.url;
  mossModel = 'moss-live-1.0';
}

const T0 = Date.now();
const ms = () => Date.now() - T0;
const consoleLines = [];
const logs = [];
const out = {
  probe: 'P11',
  title: '本地端到端冒烟：真实 MOSS + 插件 dist 类（fake DSH Host 端口）',
  startedAt: nowIso(),
  mode,
  config: {
    mossUrl,
    mossModel,
    credentialSource: mode === 'real' ? 'repo-root .env MOSS_LIVE_API_KEY via lib.mjs getConfig()' : 'mock MOSS (no .env key)',
    fakeCredentialRef: FAKE_CRED_REF,
  },
  environment: { node: process.version, platform: process.platform },
  steps: [],
  checks: [],
  evidence: {},
  processIssues: [],
  warnings: [],
  fatal: null,
};

/* -------------------------------------------------------------------------- */
/* Secret-safe logging                                                        */
/* -------------------------------------------------------------------------- */
function scrubText(value) {
  let s = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  if (apiKey) s = s.split(apiKey).join('<redacted>');
  if (FAKE_CRED_VALUE) s = s.split(FAKE_CRED_VALUE).join('<redacted-fake-credential>');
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
  } catch {
    return scrubText(String(value));
  }
}
function log(...args) {
  const parts = args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()));
  const line = scrubText(parts.join(' '));
  consoleLines.push(`[${new Date().toISOString().slice(11, 23)} +${ms()}ms] ${line}`);
  console.log(line);
}
function makeLogger(tag) {
  const push = (level, message, meta) => {
    if (level === 'debug' && !process.env.P11_DEBUG) return;
    if (logs.length >= 5000) return;
    const text = message instanceof Error ? message.message : typeof message === 'string' ? message : (() => { try { return JSON.stringify(message); } catch { return String(message); } })();
    const entry = { ms: ms(), tag, level, message: scrubText(text) };
    if (meta !== undefined) entry.meta = safeJson(meta);
    logs.push(entry);
  };
  return {
    debug: (m, meta) => push('debug', m, meta),
    info: (m, meta) => push('info', m, meta),
    warn: (m, meta) => push('warn', m, meta),
    error: (m, meta) => push('error', m, meta),
  };
}
const mgrLogger = makeLogger('manager');
const mossLogger = makeLogger('moss');

function ensure(condition, message) {
  if (!condition) throw new Error(`ASSERT: ${message}`);
}
function check(name, ok, detail) {
  out.checks.push({ name, ok: ok === true, detail: detail === undefined ? null : safeJson(detail) });
  log(`  check ${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  return ok === true;
}
async function step(id, title, fn) {
  const rec = { id, title, startedAt: nowIso(), startMs: ms(), ok: false };
  out.steps.push(rec);
  log(`\n=== [${id}] ${title}`);
  try {
    const details = await fn(rec);
    rec.details = details === undefined ? null : safeJson(details);
    rec.ok = true;
    log(`  PASS [${id}] in ${ms() - rec.startMs}ms`);
  } catch (error) {
    rec.error = { name: error?.name ?? null, message: scrubText(error?.message ?? String(error)), stack: scrubText(String(error?.stack ?? '').split('\n').slice(0, 6).join('\n')) };
    log(`  FAIL [${id}] ${rec.error.message}`);
  }
  rec.ms = ms() - rec.startMs;
  rec.endedAt = nowIso();
  return rec.ok;
}
async function waitFor(predicate, timeoutMs, intervalMs = 25) {
  try {
    await waitUntil(predicate, { timeoutMs, intervalMs });
    return true;
  } catch {
    return false;
  }
}

process.on('unhandledRejection', (reason) => {
  try {
    out.processIssues.push({ ms: ms(), kind: 'unhandledRejection', message: scrubText(reason?.stack ?? reason?.message ?? String(reason)) });
  } catch { /* ignore */ }
});
process.on('uncaughtException', (error) => {
  try {
    out.processIssues.push({ ms: ms(), kind: 'uncaughtException', message: scrubText(error?.stack ?? String(error)) });
  } catch { /* ignore */ }
});
process.on('warning', (warning) => {
  try {
    out.warnings.push({ ms: ms(), name: warning?.name ?? null, message: scrubText(warning?.message ?? String(warning)) });
  } catch { /* ignore */ }
});

/* -------------------------------------------------------------------------- */
/* Shared recording state                                                     */
/* -------------------------------------------------------------------------- */
const frames = [];       // sanitized inbound JSON frames (from conn 'frame')
const outbound = [];     // JSON frames handed to the socket (wrapped conn.sendOnSocket)
const events = [];       // connection / manager / injected lifecycle events
const taskUpdates = [];  // manager.delegation 'task-updated'
const audioOut = [];     // manager.onAudioOut chunks (host-facing, labeled by the manager)
const transcripts = [];  // manager.onTranscript lines
const reminderEvents = [];
const state = {
  manager: null,
  conn: null,
  configureCalls: [],
  connectCalls: [],
  closeCalls: [],
  toolSubmissions: [],
  injectedFrames: [],
  reconnect: null,
  d2: { id: null, injectedAt: null, attachedSeenAt: null },
  autoAckPlayback: true,
  pendingDuringHold: null,
};
const D1 = `dlg_p11_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
const D2 = `dlg_p11r2_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
const OBJECTIVE_1 = '列出会话';
const OBJECTIVE_2 = '第二轮：核对白名单会话列表';
const PROGRESS_TEXT = '正在列出白名单会话';
const ASSISTANT_TEXT = '已列出白名单会话：会话A-修复登录超时（s1）。[p11-fake-result]';

function frameClientEventId(frame) {
  const d = frame?.data ?? {};
  return d?.error?.client_event_id ?? d?.client_event_id ?? null;
}
function pendingSummary(pending) {
  return (pending ?? []).map((f) => ({ eventId: f.eventId, delegationId: f.delegationId, kind: f.kind, status: f.status, tries: f.tries, contentPreview: previewString(String(f.content ?? ''), 120) }));
}
function summarizeTask(task) {
  if (!task) return null;
  return {
    taskId: task.taskId,
    delegationId: task.delegationId,
    targetSessionId: task.targetSessionId,
    targetTitle: task.targetTitle,
    objective: task.objective,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    rpcId: task.rpcId ?? null,
    turn: task.turn ?? null,
    result: task.result ?? null,
    uncertainty: task.uncertainty ?? null,
    progress: Array.isArray(task.progress) ? task.progress.map((p) => ({ at: p.at, source: p.source ?? null, text: previewString(String(p.text ?? ''), 300), spoken: p.spoken ?? null })) : [],
  };
}
function makeDelegationFrame(delegationId, objective, eventId) {
  return {
    action: 'session.delegation.created',
    data: {
      delegation: { id: delegationId, target: 'client', type: 'delegation' },
      objective,
      purpose: 'task',
      context: [],
      event_id: eventId,
    },
  };
}
function injectServerFrame(note, frame) {
  const conn = state.conn;
  ensure(conn && conn.currentSocket, `injectServerFrame(${note}): no current socket`);
  ensure(conn.currentSocket.attached === true, `injectServerFrame(${note}): socket is not attached`);
  state.injectedFrames.push({ ms: ms(), note, action: frame.action, socketId: conn.currentSocket.id, delegationId: frame.data?.delegation?.id ?? null, callId: frame.data?.call_id ?? null });
  events.push({ ms: ms(), kind: 'injected-frame', note, action: frame.action });
  conn.onSocketMessage(conn.currentSocket, Buffer.from(JSON.stringify(frame), 'utf8'), false);
}
function describeOutbound(frame, socketId) {
  const base = { ms: ms(), socketId: socketId ?? null };
  const action = frame?.action ?? null;
  if (action === 'session.update') {
    const s = frame.session ?? {};
    return {
      ...base, action,
      session: {
        keys: Object.keys(s),
        persona: s.persona ?? null,
        instructions: typeof s.instructions === 'string' ? { chars: Array.from(s.instructions).length, utf8Bytes: Buffer.byteLength(s.instructions, 'utf8'), sha256_16: createHash('sha256').update(s.instructions).digest('hex').slice(0, 16) } : null,
        toolNames: Array.isArray(s.tools) ? s.tools.map((t) => t?.name ?? null) : null,
        scenario: s.scenario ?? null,
        reply_language: s.reply_language ?? null,
        idle_timeout_s: s.idle_timeout_s ?? null,
        wake_policy: s.wake_policy ?? null,
      },
    };
  }
  if (action === 'media.configure') return { ...base, action, frame: safeJson(frame) };
  if (typeof action === 'string' && action.endsWith('.append')) {
    return { ...base, action, event_id: frame.event_id ?? null, delegation_id: frame.delegation_id ?? null, status: frame.status ?? null, chars: typeof frame.content === 'string' ? Array.from(frame.content).length : null, contentPreview: previewString(String(frame.content ?? ''), 180) };
  }
  if (action === 'conversation.item.create') {
    const it = frame.item ?? {};
    return { ...base, action, item: { type: it.type ?? null, call_id: it.call_id ?? null, outputChars: typeof it.output === 'string' ? it.output.length : null, outputPreview: previewString(String(it.output ?? ''), 320) } };
  }
  if (action === 'response.create') return { ...base, action, response: frame.response ?? null };
  return { ...base, action, frame: summarizeOutbound(frame) };
}
function instrumentConnection(conn) {
  // Track every JSON frame handed to the socket.
  const origSendOnSocket = conn.sendOnSocket.bind(conn);
  conn.sendOnSocket = (sock, frame) => {
    try { outbound.push(describeOutbound(frame, sock?.id ?? null)); } catch { /* logging must never break transport */ }
    return origSendOnSocket(sock, frame);
  };
  // Record graceful close calls and their result.
  const origClose = conn.close.bind(conn);
  conn.close = async () => {
    const entry = { startMs: ms(), ok: null };
    state.closeCalls.push(entry);
    try {
      const result = await origClose();
      entry.endMs = ms();
      entry.ok = true;
      entry.result = safeJson(result);
      return result;
    } catch (error) {
      entry.endMs = ms();
      entry.ok = false;
      entry.error = scrubText(error?.message ?? String(error));
      throw error;
    }
  };
  // Record outbound tool submissions (full output text is kept only as a preview here).
  const origSubmitToolResult = conn.submitToolResult.bind(conn);
  conn.submitToolResult = async (callId, output, opts) => {
    const entry = { ms: ms(), callId, outputChars: typeof output === 'string' ? output.length : 0, outputPreview: previewString(String(output ?? ''), 600), ok: null };
    state.toolSubmissions.push(entry);
    try {
      const result = await origSubmitToolResult(callId, output, opts);
      entry.doneMs = ms();
      entry.ok = result?.ok === true;
      entry.reason = result?.reason ?? null;
      return result;
    } catch (error) {
      entry.doneMs = ms();
      entry.ok = false;
      entry.reason = 'threw';
      entry.error = scrubText(error?.message ?? String(error));
      throw error;
    }
  };
  conn.on('frame', (frame) => {
    let data = frame?.data ?? null;
    try {
      const text = JSON.stringify(data);
      if (text && text.length > 1800) data = { _preview: text.slice(0, 1800), _chars: text.length };
    } catch { data = { _unserializable: true }; }
    frames.push({ ms: ms(), action: frame?.action ?? null, data });
  });
  conn.on('state', (s) => events.push({ ms: ms(), kind: 'conn-state', state: s }));
  conn.on('error', (info) => events.push({ ms: ms(), kind: 'conn-error', info: safeJson(info) }));
  conn.on('fatal', (info) => events.push({ ms: ms(), kind: 'conn-fatal', info: safeJson(info) }));
  conn.on('session-attached', (info) => events.push({ ms: ms(), kind: 'session-attached', info: safeJson(info) }));
  conn.on('attached', (info) => {
    events.push({ ms: ms(), kind: 'attached', info: safeJson(info) });
    if (info?.sameSession === true && state.d2.id && !state.d2.injectedAt) {
      state.d2.attachedSeenAt = ms();
      // Inject a second delegation right after the same-session re-attach so its first append is produced while the
      // replay barrier (holdReplay) is armed, and can only be sent after releaseReplay().
      setImmediate(() => {
        try {
          state.d2.injectedAt = ms();
          injectServerFrame('delegation-created(dlg2, during reconnect replay barrier)', makeDelegationFrame(state.d2.id, OBJECTIVE_2, `evt_p11_dlg2_${randomUUID().slice(0, 8)}`));
        } catch (error) {
          events.push({ ms: ms(), kind: 'd2-inject-error', message: scrubText(error?.message ?? String(error)) });
        }
      });
    }
  });
  conn.on('reconnected', (info) => events.push({ ms: ms(), kind: 'reconnected', info: safeJson(info) }));
  conn.on('session-changed', (info) => events.push({ ms: ms(), kind: 'session-changed', info: safeJson(info) }));
  conn.on('session-paused', (info) => events.push({ ms: ms(), kind: 'session-paused', info: safeJson(info) }));
  conn.on('session-resumed', (info) => events.push({ ms: ms(), kind: 'session-resumed', info: safeJson(info) }));
  conn.on('session-closed', (info) => events.push({ ms: ms(), kind: 'session-closed', info: safeJson(info) }));
  conn.on('pong', (info) => events.push({ ms: ms(), kind: 'pong', info: safeJson(info) }));
  conn.on('append-acked', (p) => events.push({ ms: ms(), kind: 'append-acked', eventId: p?.eventId ?? null, delegationId: p?.delegationId ?? null, action: p?.action ?? null }));
  conn.on('append-rejected', (p) => events.push({ ms: ms(), kind: 'append-rejected', eventId: p?.eventId ?? null, code: p?.code ?? null, message: p?.message ?? null }));
  conn.on('append-timeout', (p) => events.push({ ms: ms(), kind: 'append-timeout', eventId: p?.eventId ?? null, kindOfAppend: p?.kind ?? null }));
  conn.on('function-call', (p) => events.push({ ms: ms(), kind: 'function-call', callId: p?.callId ?? null, name: p?.name ?? null, argumentsPreview: previewString(String(p?.arguments ?? ''), 200), responseId: p?.responseId ?? null }));
  conn.on('tool-output-created', (p) => events.push({ ms: ms(), kind: 'tool-output-created', callId: p?.callId ?? null }));
  conn.on('delegation-created', (p) => events.push({ ms: ms(), kind: 'delegation-created', delegationId: p?.delegationId ?? null, objectivePreview: previewString(String(p?.objective ?? ''), 160), purpose: p?.purpose ?? null }));
  conn.on('delegation-cancelled', (p) => events.push({ ms: ms(), kind: 'delegation-cancelled', delegationId: p?.delegationId ?? null, reason: p?.reason ?? null }));
  conn.on('audio-context', (ctx) => events.push({ ms: ms(), kind: 'audio-context', chunkId: ctx?.chunkId ?? null, runId: ctx?.runId ?? null, turnId: ctx?.turnId ?? null, durationMs: ctx?.durationMs ?? null }));
  conn.on('audio-done', (p) => {
    events.push({ ms: ms(), kind: 'audio-done', runId: p?.runId ?? null, turnId: p?.turnId ?? null });
    if (state.autoAckPlayback && p?.runId) {
      try { conn.sendPlaybackRunCompleted(String(p.runId), p.turnId !== undefined ? { turnId: String(p.turnId) } : {}); } catch { /* ignore */ }
    }
  });
  conn.on('audio-stop', (p) => events.push({ ms: ms(), kind: 'audio-stop', runId: p?.runId ?? null, turnId: p?.turnId ?? null, reason: p?.reason ?? null }));
  conn.on('audio', (chunk) => {
    const buf = Buffer.isBuffer(chunk?.data) ? chunk.data : Buffer.from(chunk?.data ?? []);
    events.push({
      ms: ms(), kind: 'audio', bytes: buf.length, sampleRate: chunk?.sampleRate ?? null,
      chunkId: chunk?.chunkId ?? null, runId: chunk?.runId ?? null, turnId: chunk?.turnId ?? null, durationMs: chunk?.durationMs ?? null,
      headHex: buf.subarray(0, 12).toString('hex'),
    });
    if (state.autoAckPlayback && chunk?.chunkId) {
      try {
        conn.sendPlaybackCompleted(String(chunk.chunkId), {
          ...(chunk.runId !== undefined ? { runId: String(chunk.runId) } : {}),
          ...(chunk.turnId !== undefined ? { turnId: String(chunk.turnId) } : {}),
        });
      } catch { /* ignore */ }
    }
  });
  // Close code / reason of every underlying socket (instrumentation of the connection's own handler).
  const origOnSocketClose = conn.onSocketClose.bind(conn);
  conn.onSocketClose = (sock, code, reasonBuf) => {
    let reason = '';
    try { reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : typeof reasonBuf === 'string' ? reasonBuf : reasonBuf ? String(reasonBuf) : ''; } catch { reason = ''; }
    events.push({ ms: ms(), kind: 'socket-close', socketId: sock?.id ?? null, code, reason: scrubText(reason).slice(0, 120) });
    return origOnSocketClose(sock, code, reasonBuf);
  };
  // Record configure() round-trips (initial + post-reconnect re-configure).
  const origConfigure = conn.configure.bind(conn);
  conn.configure = async (options) => {
    const entry = {
      seq: state.configureCalls.length + 1, startMs: ms(), ok: null,
      toolsSent: Array.isArray(options?.tools) ? options.tools.map((t) => t?.name ?? null) : null,
      fields: {
        personaName: options?.persona?.name ?? null, replyLanguage: options?.replyLanguage ?? null,
        idleTimeoutS: options?.idleTimeoutS ?? null, wakePolicy: options?.wakePolicy ?? null,
        outputSampleRate: options?.outputSampleRate ?? null,
        instructionsChars: typeof options?.instructions === 'string' ? Array.from(options.instructions).length : null,
      },
    };
    state.configureCalls.push(entry);
    try {
      const result = await origConfigure(options);
      entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = true;
      entry.result = {
        updatedSession: result?.updatedSession === true,
        sessionUpdatedTools: result?.sessionUpdated?.tools ?? null,
        replyLanguage: result?.sessionUpdated?.replyLanguage ?? null,
        mediaOutputSampleRate: result?.media?.outputSampleRate ?? null,
        mediaInputSampleRate: result?.media?.inputSampleRate ?? null,
      };
      return result;
    } catch (error) {
      entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = false;
      entry.error = { name: error?.name ?? null, code: error?.code ?? null, message: scrubText(error?.message ?? String(error)) };
      throw error;
    }
  };
  const origConnect = conn.connect.bind(conn);
  conn.connect = async (sessionId) => {
    const entry = { startMs: ms(), requestedSessionId: typeof sessionId === 'string' ? sessionId : null, ok: null };
    state.connectCalls.push(entry);
    try {
      const info = await origConnect(sessionId);
      entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = true; entry.info = safeJson(info);
      return info;
    } catch (error) {
      entry.endMs = ms(); entry.ms = entry.endMs - entry.startMs; entry.ok = false; entry.error = scrubText(error?.message ?? String(error));
      throw error;
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Fake DSH Host ctx (mirrors test/integration.test.mjs createFakeCtx)        */
/* -------------------------------------------------------------------------- */
function createFakeCtx(dsh, credentialsMap) {
  const listeners = new Map();
  const effects = [];
  const rpcHandlers = new Map();
  const credentials = {
    async resolve(ref) {
      const value = credentialsMap.get(String(ref));
      return value === undefined ? undefined : { value, source: 'file' };
    },
    async set(ref, value) { credentialsMap.set(String(ref), value); },
    async unset(ref) { credentialsMap.delete(String(ref)); },
    async describe(ref) {
      return credentialsMap.has(String(ref))
        ? { configured: true, source: 'file', writable: true, masked: '••••' }
        : { configured: false, writable: true };
    },
  };
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      stream: () => { throw new Error('p11: fake llm is not configured'); },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock-1' }) },
    credentials,
    connection: { rpc: { handle(channel, handler) { rpcHandlers.set(channel, handler); return () => rpcHandlers.delete(channel); } } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get() { return undefined; },
    effect(fn) { const disposer = fn(); effects.push(disposer); return () => {}; },
    fiber: {},
  };
  return { ctx, credentials };
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */
let manager = null;
let store = null;
let dataDir = null;
const credentialsMap = new Map();
const promptScripts = [];
const dshScript = [];
let snap = null;

function appendOutcomeOf(o) {
  const ackAction = typeof o.action === 'string' ? o.action.replace(/\.append$/, '.appended') : '';
  const ack = frames.find((f) => f.ms >= o.ms && f.action === ackAction && f.data?.client_event_id === o.event_id);
  const rej = frames.find((f) => f.ms >= o.ms && f.action === 'error' && frameClientEventId(f) === o.event_id);
  if (ack) return { outcome: 'acked', ackMs: ack.ms, rttMs: ack.ms - o.ms };
  if (rej) return { outcome: 'rejected', ackMs: rej.ms, rttMs: rej.ms - o.ms, rejectCode: rej.data?.error?.code ?? rej.data?.code ?? null, rejectMessage: rej.data?.error?.message ?? rej.data?.message ?? null };
  const evAck = events.find((e) => e.kind === 'append-acked' && e.ms >= o.ms && e.eventId === o.event_id);
  if (evAck) return { outcome: 'acked', ackMs: evAck.ms, rttMs: evAck.ms - o.ms };
  const evRej = events.find((e) => e.kind === 'append-rejected' && e.ms >= o.ms && e.eventId === o.event_id);
  if (evRej) return { outcome: 'rejected', ackMs: evRej.ms, rttMs: evRej.ms - o.ms, rejectCode: evRej.code ?? null };
  const evTimeout = events.find((e) => e.kind === 'append-timeout' && e.ms >= o.ms && e.eventId === o.event_id);
  if (evTimeout) return { outcome: 'timeout' };
  return { outcome: 'pending' };
}
function correlateAppends(delegationId) {
  return outbound
    .filter((o) => typeof o.action === 'string' && o.action.endsWith('.append') && (delegationId === undefined || o.delegation_id === delegationId))
    .map((o) => ({ ms: o.ms, action: o.action, event_id: o.event_id, delegation_id: o.delegation_id, status: o.status, contentPreview: o.contentPreview, ...appendOutcomeOf(o) }));
}
async function settleAppends(timeoutMs) {
  const end = Date.now() + timeoutMs;
  let pending = [];
  for (;;) {
    const appends = outbound.filter((o) => typeof o.action === 'string' && o.action.endsWith('.append'));
    const allResolved = appends.length > 0 && appends.every((o) => appendOutcomeOf(o).outcome !== 'pending');
    try { pending = await store.pendingAll(); } catch { pending = []; }
    if (allResolved || Date.now() >= end) return { allResolved, pending };
    await delay(50);
  }
}
async function waitForTask(delegationId, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    try {
      const list = await store.list();
      const found = list.find((t) => t.delegationId === delegationId);
      if (found) {
        last = found;
        if (['completed', 'failed', 'cancelled', 'ambiguous'].includes(found.status)) return found;
      }
    } catch { /* store busy */ }
    if (Date.now() >= end) return last;
    await delay(40);
  }
}

try {
  /* ------------------------------- setup ---------------------------------- */
  dataDir = await mkdtemp(join(tmpdir(), 'moss-concertante-p11-'));
  store = new JsonStore({ dataDir });
  await store.saveSettings({
    ...DEFAULT_SETTINGS,
    allowedSessionIds: ['s1'],
    profile: { ...DEFAULT_PROFILE },
    timelineReceipts: false,
  });
  const dsh = createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '会话A-修复登录超时', s2: '会话B-写周报' },
    sessions: [
      { sessionId: 's1', title: '会话A-修复登录超时', cwd: 'D:\\work\\alpha', updatedAt: 1001 },
      { sessionId: 's2', title: '会话B-写周报', cwd: 'D:\\work\\alpha', updatedAt: 1002 },
    ],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1', 's2'] }],
  });
  credentialsMap.set('MOSS_LIVE_API_KEY', apiKey);
  const fake = createFakeCtx(dsh, credentialsMap);

  // Fake target-session behaviour: respond to the task prompt, call voice_report_progress, answer, end the turn.
  dsh.onPrompt(({ sessionId, requestId, text }) => {
    const preview = previewString(String(text ?? ''), 400);
    promptScripts.push({ ms: ms(), sessionId, requestId, textPreview: preview, textChars: String(text ?? '').length });
    void (async () => {
      try {
        const turn = dsh.startTurn(sessionId, { rpcId: requestId, text: text ?? '' });
        dsh.userMessage(sessionId, { rpcId: requestId, text: text ?? '' });
        const agent = dsh.agent(sessionId);
        let progressToolVisible = false;
        try {
          await waitUntil(() => dsh.tools.isVisible(agent, 'concertante_backend_report_progress'), { timeoutMs: 1500, intervalMs: 10 });
          progressToolVisible = true;
        } catch { progressToolVisible = false; }
        if (progressToolVisible) {
          const pr = await dsh.tools.invoke(agent, 'concertante_backend_report_progress', { text: PROGRESS_TEXT });
          dshScript.push({ ms: ms(), kind: 'concertante_backend_report_progress', ok: pr?.ok === true, valuePreview: previewString(JSON.stringify(pr?.value ?? pr?.error ?? null), 200) });
        }
        await delay(120);
        dsh.assistantMessage(sessionId, { turn, text: ASSISTANT_TEXT });
        dsh.endTurn(sessionId, { turn });
        dshScript.push({ ms: ms(), kind: 'turn-completed', sessionId, requestId, turn, progressToolVisible });
      } catch (error) {
        dshScript.push({ ms: ms(), kind: 'script-error', message: scrubText(error?.stack ?? String(error)) });
      }
    })();
  });

  manager = new GlobalVoiceManager({
    ctx: fake.ctx,
    store,
    mossUrl,
    mossModel,
    logger: mgrLogger,
    mossLogger,
    createToolRegistry: () => dsh.tools,
    executorOptions: { pickupGraceMs: 15, pollIntervalMs: 5, catchUpTimeoutMs: 400, cancelGraceMs: 100, waitTimeoutMs: 8000 },
    connectionFactory: (connOptions) => {
      const conn = new MossConnection(connOptions);
      state.conn = conn;
      instrumentConnection(conn);
      return conn;
    },
    now: Date.now,
  });
  state.manager = manager;
  await manager.ensureReady();
  manager.onStateChange((s) => events.push({ ms: ms(), kind: 'mgr-state', state: s }));
  manager.onAudioOut((chunk) => audioOut.push({ ms: ms(), sampleRate: chunk?.sampleRate ?? null, bytes: chunk?.data?.length ?? chunk?.data?.byteLength ?? null, chunkId: chunk?.chunkId ?? null, runId: chunk?.runId ?? null, turnId: chunk?.turnId ?? null, last: chunk?.last === true }));
  manager.onTranscript((line) => transcripts.push({ ms: ms(), role: line?.role ?? null, textPreview: previewString(String(line?.text ?? ''), 200) }));
  manager.delegation.on('task-updated', (task) => taskUpdates.push({ ms: ms(), taskId: task?.taskId ?? null, delegationId: task?.delegationId ?? null, status: task?.status ?? null, progressLen: Array.isArray(task?.progress) ? task.progress.length : 0 }));
  manager.onCredentialRequest((notice) => reminderEvents.push({ ms: ms(), ref: notice?.ref ?? null, requestId: notice?.requestId ?? null, notifyCount: notice?.notifyCount ?? null, reason: notice?.reason ?? null }));

  /* --------------------------- P11-0 init ------------------------------- */
  await step('P11-0', '初始化：真实 dist 类 + JsonStore(临时目录) + fake DSH Host 端口 + 白名单/目标会话', async () => {
    await manager.setCurrentTarget('s1');
    const registered = [...dsh.tools.definitions.keys()];
    const info = {
      mode, mossUrl, mossModel,
      dataDir,
      className: { manager: manager.constructor.name, executor: manager.executor?.constructor?.name, delegation: manager.delegation?.constructor?.name, store: store.constructor.name },
      instanceofChecks: {
        managerIsGlobalVoiceManager: manager instanceof GlobalVoiceManager,
        executorIsTaskExecutor: manager.executor instanceof TaskExecutor,
        delegationIsDelegationStateManager: manager.delegation instanceof DelegationStateManager,
        storeIsJsonStore: store instanceof JsonStore,
        connIsMossConnection: state.conn instanceof MossConnection,
      },
      foregroundTools: { count: FOREGROUND_TOOLS.length, names: FOREGROUND_TOOLS.map((t) => t.name), schemas: foregroundToolSchemas().map((t) => t.name) },
      registeredToolNames: registered,
      settings: { allowedSessionIds: manager.getAllowedSessionIds(), target: manager.getCurrentTarget(), targetInfo: manager.getTargetInfo(), profile: { ...manager.settings.profile } },
      timelineReceipts: manager.settings.timelineReceipts,
      credentialToolsRegistered: registered.includes(VOICE_GET_CREDENTIAL_TOOL_NAME) && registered.includes(VOICE_REQUEST_CREDENTIAL_TOOL_NAME),
      progressToolRegistered: registered.includes('concertante_backend_report_progress'),
    };
    ensure(info.instanceofChecks.managerIsGlobalVoiceManager, 'manager must be a GlobalVoiceManager');
    ensure(info.instanceofChecks.executorIsTaskExecutor, 'executor must be the real dist TaskExecutor');
    ensure(info.instanceofChecks.delegationIsDelegationStateManager, 'delegation must be the real dist DelegationStateManager');
    ensure(info.instanceofChecks.storeIsJsonStore, 'store must be the real dist JsonStore');
    ensure(registered.includes(VOICE_GET_CREDENTIAL_TOOL_NAME) && registered.includes(VOICE_REQUEST_CREDENTIAL_TOOL_NAME), 'credential tools must be registered on ctx.tools');
    ensure(registered.includes('concertante_backend_report_progress'), 'concertante_backend_report_progress must be registered by the executor');
    ensure(FOREGROUND_TOOLS.length === 6, 'expected 6 foreground tools');
    ensure(manager.getCurrentTarget() === 's1', 'target session s1 must be selected');
    check('init.real-dist-classes', info.instanceofChecks.executorIsTaskExecutor && info.instanceofChecks.delegationIsDelegationStateManager && info.instanceofChecks.storeIsJsonStore, 'GlobalVoiceManager/TaskExecutor/DelegationStateManager/JsonStore');
    check('init.foreground-tools-6', FOREGROUND_TOOLS.length === 6, FOREGROUND_TOOLS.map((t) => t.name).join(','));
    check('init.credential-tools-registered', info.credentialToolsRegistered, 'concertante_backend_get_credential + concertante_backend_request_credential on ctx.tools');
    check('init.target-selected', manager.getCurrentTarget() === 's1', JSON.stringify(info.settings.targetInfo));
    return info;
  });

  /* --------------------------- P11-1 startCall --------------------------- */
  await step('P11-1', 'startCall：真实 MOSS 建连(memory_scope=user, delegation=client) → configure(完整 profile) → session.updated ack + media.configured', async () => {
    const t0 = ms();
    snap = await manager.startCall();
    const startMs = ms() - t0;
    const conn = state.conn;
    ensure(conn instanceof MossConnection, 'startCall must have created the real MossConnection');
    ensure(manager.configuredConn === conn, 'manager.configuredConn must be the real connection after configure');
    const attachFrame = frames.find((f) => f.action === 'session_attached');
    const updOut = outbound.find((o) => o.action === 'session.update');
    const medOut = outbound.find((o) => o.action === 'media.configure');
    const attachOut = outbound.find((o) => o.action === 'attach_session');
    ensure(attachOut, 'attach_session was not sent');
    ensure(attachFrame, 'no session_attached frame received');
    ensure(updOut, 'session.update was not sent');
    ensure(medOut, 'media.configure was not sent');
    const updAck = frames.find((f) => f.ms >= updOut.ms && f.action === 'session.updated' && Array.isArray(f.data?.tools));
    const medAck = frames.find((f) => f.ms >= medOut.ms && f.action === 'media.configured');
    ensure(updAck, 'no session.updated ack after session.update');
    ensure(medAck, 'no media.configured ack after media.configure');
    const sentTools = updOut.session?.toolNames ?? [];
    const echoTools = Array.isArray(updAck.data?.tools) ? updAck.data.tools : [];
    const sortedEqual = sentTools.length === echoTools.length && [...sentTools].sort().join('|') === [...echoTools].sort().join('|');
    const echoIsRegistrationOrder = sentTools.join('|') === echoTools.join('|');
    const cfgCall = state.configureCalls[0];
    ensure(cfgCall && cfgCall.ok === true, `initial configure did not succeed: ${JSON.stringify(cfgCall?.error ?? null)}`);
    const evidence = {
      callId: snap.callId, snapshot: safeJson(snap), startCallMs: startMs,
      sessionId: conn.sessionId,
      attachRequest: attachOut.frame?.action === 'attach_session' ? attachOut.frame : { note: 'see outbound[0]' },
      attachFrame: { ms: attachFrame.ms, data: attachFrame.data },
      attachRttMs: attachFrame.ms - attachOut.ms,
      sessionUpdate: { sentMs: updOut.ms, ackMs: updAck.ms, rttMs: updAck.ms - updOut.ms, ackData: updAck.data, sentTools, echoTools, sameMultiset: sortedEqual, echoInRegistrationOrder: echoIsRegistrationOrder },
      mediaConfigure: { sentMs: medOut.ms, ackMs: medAck.ms, rttMs: medAck.ms - medOut.ms, requestedSampleRate: medOut.frame?.output_audio?.sample_rate ?? null, ackData: medAck.data, ackedOutputSampleRate: medAck.data?.output_audio?.sample_rate ?? null },
      outputSampleRateLabelAfterConfigure: conn.outputSampleRate,
      taggedModeEnabled: conn.taggedModeEnabled,
      configureCalls: state.configureCalls,
      lastAttach: conn.lastAttach,
      managerCallState: manager.getCallState(),
      replayHeldAfterStart: manager.delegation.replayHeld(),
      unsolicitedSessionUpdated: frames.filter((f) => f.action === 'session.updated' && f.ms < updOut.ms).map((f) => ({ ms: f.ms, data: f.data })),
    };
    out.evidence.configure = evidence;
    check('startCall.returned-live', snap && (snap.state === 'attached' || snap.state === 'paused') && manager.isCallLive() === true, `snapshot.state=${snap?.state}`);
    check('attach.memory_scope-user_delegation-client', attachFrame.data?.delegation === 'client' && attachFrame.data?.memory_scope === 'user', `delegation=${attachFrame.data?.delegation} memory_scope=${attachFrame.data?.memory_scope} model=${attachFrame.data?.actual_model_id ?? '-'}`);
    check('configure.ok-within-default-timeout', cfgCall.ok === true && cfgCall.ms < 10000, `configure ${cfgCall.ms}ms (default timeout 10000ms)`);
    check('configure.session.updated-ack-matched', updAck.data?.error === '' && sortedEqual, `echo tools=${JSON.stringify(echoTools)}`);
    check('configure.reply_language-zh', updAck.data?.reply_language === 'zh', `reply_language=${updAck.data?.reply_language}`);
    const sentKeys = updOut.session?.keys ?? [];
    const requiredKeys = ['persona', 'instructions', 'tools', 'scenario', 'reply_language', 'idle_timeout_s', 'wake_policy'];
    const sentFullProfile = requiredKeys.every((k) => sentKeys.includes(k)) && updOut.session?.reply_language === 'zh' && updOut.session?.idle_timeout_s === 30 && updOut.session?.wake_policy?.type === 'speech' && updOut.session?.scenario?.preset === 'normal' && sentTools.length === 6 && (updOut.session?.instructions?.chars ?? 0) > 0 && updOut.session?.persona?.name === '小莫';
    check('configure.sent-full-profile', sentFullProfile, JSON.stringify({ keys: sentKeys, reply_language: updOut.session?.reply_language, idle_timeout_s: updOut.session?.idle_timeout_s, wake_policy: updOut.session?.wake_policy, scenario: updOut.session?.scenario, tools: sentTools.length, instructionsChars: updOut.session?.instructions?.chars, outputSampleRateOption: cfgCall.fields?.outputSampleRate, personaName: updOut.session?.persona?.name }));
    check('configure.media.sample-rate-24000', medOut.frame?.output_audio?.sample_rate === 24000 && medAck.data?.output_audio?.sample_rate === 24000 && cfgCall.result?.mediaOutputSampleRate === 24000, `requested=${medOut.frame?.output_audio?.sample_rate} acked=${medAck.data?.output_audio?.sample_rate} result=${cfgCall.result?.mediaOutputSampleRate}`);
    check('configure.output-sample-rate-label-24000', conn.outputSampleRate === 24000, `conn.outputSampleRate=${conn.outputSampleRate}`);
    check('configure.replayReleased', manager.delegation.replayHeld() === false, 'replayHeld()=false');
    return evidence;
  });

  /* --------------------------- P11-2 delegation -------------------------- */
  await step('P11-2', '注入 session.delegation.created(objective="列出会话") → 真实 TaskExecutor 跑 fake 目标会话 → concertante_backend_report_progress → final append → 观察真实 MOSS ack', async () => {
    ensure(state.conn && state.conn.state !== 'closed', 'connection must be alive');
    injectServerFrame('delegation-created(dlg1)', makeDelegationFrame(D1, OBJECTIVE_1, `evt_p11_dlg1_${randomUUID().slice(0, 8)}`));
    const task = await waitForTask(D1, 15000);
    ensure(task, 'task for the injected delegation was never persisted');
    const settle = await settleAppends(5000);
    const appends = correlateAppends(D1);
    const progressAppend = appends.find((a) => a.status === 'in_progress' && a.contentPreview.includes(PROGRESS_TEXT));
    const finalAppend = appends.find((a) => a.status === 'completed' && a.contentPreview.includes('p11-fake-result'));
    const details = {
      delegationId: D1, objective: OBJECTIVE_1,
      task: summarizeTask(task),
      promptScripts: promptScripts.filter((p) => p.sessionId === 's1').slice(-3),
      dshScript: dshScript.slice(),
      taskUpdates: taskUpdates.filter((u) => u.delegationId === D1),
      appends,
      outboxPendingAfterSettle: pendingSummary(settle.pending),
      appendAckEvents: events.filter((e) => ['append-acked', 'append-rejected', 'append-timeout'].includes(e.kind)),
      allAppendsResolved: settle.allResolved,
    };
    out.evidence.delegation1 = details;
    check('delegation.created-emitted', events.some((e) => e.kind === 'delegation-created' && e.delegationId === D1), `delegationId=${D1}`);
    check('delegation.executor.completed', task.status === 'completed', `task.status=${task.status}`);
    check('delegation.result-from-fake-target', typeof task.result === 'string' && task.result.includes('p11-fake-result'), previewString(String(task.result ?? ''), 120));
    check('delegation.concertante_backend_report_progress-recorded', Array.isArray(task.progress) && task.progress.some((p) => String(p.text).includes(PROGRESS_TEXT)), `progress entries=${task.progress?.length ?? 0}`);
    check('delegation.append.progress-sent', Boolean(progressAppend), progressAppend ? `action=${progressAppend.action} ms=${progressAppend.ms}` : 'no progress append outbound');
    check('delegation.append.final-sent', Boolean(finalAppend), finalAppend ? `action=${finalAppend.action} ms=${finalAppend.ms}` : 'no final append outbound');
    const ackedAll = appends.length > 0 && appends.every((a) => a.outcome === 'acked');
    check('delegation.append.all-acked-by-real-moss', ackedAll, appends.map((a) => `${a.status}:${a.outcome}${a.rejectCode ? '(' + a.rejectCode + ')' : ''}`).join(', '));
    check('delegation.outbox-empty-after-ack', settle.pending.length === 0, `pending=${settle.pending.length} ${JSON.stringify(pendingSummary(settle.pending).map((p) => p.kind + ':' + p.status))}`);
    return details;
  });

  /* --------------------------- P11-3 foreground tool --------------------- */
  await step('P11-3', '前台工具往返：注入 response.function_call_arguments.done(concertante_voice_sessions) → 真实 handler 执行 → conversation.item.create(function_call_output) → 等真实 MOSS 回显 → response.create', async () => {
    const callId = `call_p11_list_${randomUUID().slice(0, 8)}`;
    const injectedAt = ms();
    injectServerFrame('function_call(concertante_voice_sessions)', {
      action: 'response.function_call_arguments.done',
      data: { call_id: callId, name: 'concertante_voice_sessions', arguments: '{}', output_index: 0, response_id: 'run-p11-synthetic', item_id: `item_${callId}` },
    });
    const itemCreateSeen = await waitFor(() => outbound.some((o) => o.action === 'conversation.item.create' && o.item?.call_id === callId), 6000);
    const echoSeen = await waitFor(() => frames.some((f) => f.action === 'conversation.item.created' && f.data?.item?.call_id === callId), 4000);
    const responseCreateSeen = await waitFor(() => outbound.some((o) => o.action === 'response.create' && Array.isArray(o.response?.call_ids) && o.response.call_ids.includes(callId)), 2500);
    await delay(1200); // let any follow-up frames arrive
    const submission = state.toolSubmissions.find((s) => s.callId === callId) ?? null;
    const itemCreate = outbound.find((o) => o.action === 'conversation.item.create' && o.item?.call_id === callId) ?? null;
    const echoFrame = frames.find((f) => f.action === 'conversation.item.created' && f.data?.item?.call_id === callId) ?? null;
    const responseCreate = outbound.find((o) => o.action === 'response.create' && Array.isArray(o.response?.call_ids) && o.response.call_ids.includes(callId)) ?? null;
    const output = submission?.outputPreview ?? itemCreate?.item?.outputPreview ?? '';
    const details = {
      callId, injectedAt,
      toolSubmission: submission,
      itemCreate,
      echoFrame: echoFrame ? { ms: echoFrame.ms, data: echoFrame.data } : null,
      responseCreate,
      functionCallEvents: events.filter((e) => ['function-call', 'tool-output-created'].includes(e.kind)),
      followupFrames: frames.filter((f) => f.ms > injectedAt && !(f.action === 'session.updated' || f.action === 'session_attached')).slice(-12),
      errorFramesAfterInjection: frames.filter((f) => f.ms > injectedAt && f.action === 'error'),
    };
    out.evidence.tool = details;
    check('tool.concertante_voice_sessions.executed', Boolean(submission) && /"sessionId"\s*:\s*"s1"/.test(output), submission ? `outputChars=${submission.outputChars}` : 'no submitToolResult call');
    check('tool.output-whitelisted-only', /"sessionId"\s*:\s*"s1"/.test(output) && !/"sessionId"\s*:\s*"s2"/.test(output), 's1 present, s2 absent');
    check('tool.function_call_output-sent', Boolean(itemCreate) && itemCreate.item?.type === 'function_call_output', itemCreate ? `sentMs=${itemCreate.ms}` : 'missing');
    check('tool.conversation.item.created-echo', echoSeen && Boolean(echoFrame), echoFrame ? `echoMs=${echoFrame.ms} item.type=${echoFrame.data?.item?.type}` : 'real MOSS did not echo conversation.item.created for this call_id within 4000ms');
    check('tool.response.create-sent', responseCreateSeen && Boolean(responseCreate), responseCreate ? `sentMs=${responseCreate.ms} call_ids=${JSON.stringify(responseCreate.response?.call_ids)}` : 'submitToolResult did not reach response.create');
    ensure(itemCreateSeen, 'concertante_voice_sessions output was not submitted to MOSS (conversation.item.create missing)');
    ensure(echoSeen, 'real MOSS did not echo conversation.item.created(function_call_output) for the injected call_id');
    ensure(responseCreateSeen, 'response.create was not sent after the echo');
    return details;
  });

  /* --------------------------- P11-4 audio ------------------------------- */
  await step('P11-4', '音频：manager.sendAudioFrame 发静音 PCM16 上行（640B×25 + gateway 最大 1024B×5），观察下行 audio context/binary 与采样率标签', async () => {
    const conn = state.conn;
    ensure(conn && conn.currentSocket && conn.state !== 'closed', 'connection must be alive');
    const beforeFrameCount = frames.length;
    const beforeEventCount = events.length;
    const sent = { ok: 0, rejected: 0, bytes: 0 };
    const tSend = ms();
    for (let i = 0; i < 25; i++) {
      const ok = manager.sendAudioFrame(Buffer.alloc(640));
      if (ok) { sent.ok++; sent.bytes += 640; } else sent.rejected++;
      await delay(20);
    }
    const gatewaySized = { ok: 0, rejected: 0, bytes: 0 };
    for (let i = 0; i < 5; i++) {
      const ok = manager.sendAudioFrame(Buffer.alloc(1024));
      if (ok) { gatewaySized.ok++; gatewaySized.bytes += 1024; } else gatewaySized.rejected++;
      await delay(32);
    }
    const guard = {
      empty: conn.sendAudioFrame(Buffer.alloc(0)),
      oddLength: conn.sendAudioFrame(Buffer.alloc(3)),
      tooLarge: conn.sendAudioFrame(Buffer.alloc(1026)),
      nonBytes: conn.sendAudioFrame('not-buffer'),
    };
    const observeMs = 2500;
    await delay(observeMs);
    const inboundDuringWindow = frames.slice(beforeFrameCount).map((f) => ({ ms: f.ms, action: f.action, dataPreview: JSON.stringify(f.data).slice(0, 220) }));
    const audioEvents = events.slice(beforeEventCount).filter((e) => ['audio', 'audio-context', 'audio-done', 'audio-stop'].includes(e.kind));
    const errorFrames = frames.slice(beforeFrameCount).filter((f) => f.action === 'error');
    const details = {
      sent, gatewaySized, guard, observeMs,
      taggedModeEnabled: conn.taggedModeEnabled,
      micStateSentByPlugin: outbound.some((o) => o.action === 'mic_state'),
      mediaModeSentByPlugin: outbound.some((o) => o.action === 'media.mode'),
      outputSampleRateLabel: conn.outputSampleRate,
      inboundDuringWindow, errorFrames,
      audioEvents,
      managerAudioOutChunks: audioOut.slice(),
      binaryDownlinkCount: events.filter((e) => e.kind === 'audio').length,
      audioContextCount: events.filter((e) => e.kind === 'audio-context').length,
      interpretation: audioOut.length > 0 ? '下行音频已到达并带 manager 标注的 sampleRate' : '静音上行未触发模型回复（预期）；本窗口无下行 audio context/binary，采样率标签由 media.configured + conn.outputSampleRate 验证；有声回复的下行帧待语音验收',
    };
    out.evidence.audio = details;
    check('audio.silence-uplink-accepted', sent.ok === 25 && sent.rejected === 0, `${sent.ok}/25 frames accepted, ${sent.rejected} rejected`);
    check('audio.gateway-1024B-uplink-accepted', gatewaySized.ok === 5 && gatewaySized.rejected === 0, `${gatewaySized.ok}/5 frames accepted`);
    check('audio.invalid-frames-rejected', guard.empty === false && guard.oddLength === false && guard.tooLarge === false && guard.nonBytes === false, JSON.stringify(guard));
    check('audio.output-sample-rate-label-24000', conn.outputSampleRate === 24000, `conn.outputSampleRate=${conn.outputSampleRate}`);
    if (audioOut.length > 0) check('audio.downlink-chunk-labels-24000', audioOut.every((c) => c.sampleRate === 24000), `chunks=${audioOut.length}`);
    return details;
  });

  /* --------------------------- P11-5 reconnect --------------------------- */
  await step('P11-5', '重连：terminate 底层 WS → 自动带原 sessionId 重连 → 验证 reconnected sameSession + replay barrier(houReplay) + releaseReplay 后补发', async () => {
    const conn = state.conn;
    ensure(conn && conn.currentSocket, 'no current socket to terminate');
    const originalSessionId = conn.sessionId;
    state.d2.id = D2;
    const rc = { originalSessionId, terminatedAt: ms(), oldSocketId: conn.currentSocket.id, attachedAt: null, attachedInfo: null, reconnectedAt: null, reconnectedInfo: null, reconfiguredAt: null, replayTransitions: [], pendingCounts: [], d2Task: null };
    state.reconnect = rc;
    const replayOff = manager.onStateChange((s) => {
      if (s === 'attached' && rc.terminatedAt !== null && rc.attachedAt !== null && rc.reconfiguredAt === null) {
        // NOTE: the manager may emit 'attached' early (configuredConn is still the same object); the
        // authoritative reconfigure completion marker is configureCalls[1].endMs (recorded below).
      }
    });
    let lastHeld = manager.delegation.replayHeld();
    rc.replayTransitions.push({ ms: ms(), held: lastHeld, phase: 'before-terminate' });
    let firstHoldSeen = false;
    const sampler = setInterval(() => {
      const held = manager.delegation.replayHeld();
      if (held !== lastHeld) {
        lastHeld = held;
        rc.replayTransitions.push({ ms: ms(), held });
        if (held && !firstHoldSeen) {
          firstHoldSeen = true;
          store.pendingAll().then((p) => { rc.pendingCounts.push({ ms: ms(), when: 'while-held', count: p.length, frames: p.map((f) => ({ delegationId: f.delegationId, kind: f.kind, status: f.status, tries: f.tries })) }); }).catch(() => {});
        }
      }
    }, 5);
    try {
      const oldWs = conn.currentSocket.ws;
      events.push({ ms: ms(), kind: 'terminate-requested', socketId: rc.oldSocketId });
      oldWs.terminate();
      await waitFor(() => state.configureCalls.length >= 2 && state.configureCalls[1].endMs !== undefined, 12000, 25);
      if (state.configureCalls[1]?.endMs !== undefined) rc.reconfiguredAt = state.configureCalls[1].endMs;
      await waitFor(() => events.some((e) => e.kind === 'reconnected'), 1000, 10);
      const reconnectedEv = events.find((e) => e.kind === 'reconnected');
      const attachedEv = events.find((e) => e.kind === 'attached' && e.info?.sameSession === true);
      if (attachedEv) { rc.attachedAt = attachedEv.ms; rc.attachedInfo = attachedEv.info; }
      if (reconnectedEv) { rc.reconnectedAt = reconnectedEv.ms; rc.reconnectedInfo = reconnectedEv.info; }
      // Wait for the D2 task injected during the replay barrier, then give appends time to resolve.
      if (state.d2.injectedAt) {
        rc.d2Task = await waitForTask(D2, 12000);
        await settleAppends(3500);
      }
    } finally {
      clearInterval(sampler);
      replayOff();
    }
    await delay(100);
    const d2Appends = correlateAppends(D2);
    const allOutboundD2 = outbound.filter((o) => typeof o.action === 'string' && o.action.endsWith('.append') && o.delegation_id === D2);
    const firstD2Append = allOutboundD2[0] ?? null;
    const pendingAfter = await store.pendingAll();
    const details = {
      ...rc,
      configureCalls: state.configureCalls,
      lastAttach: conn.lastAttach,
      sessionIdAfter: conn.sessionId,
      connStateAfter: conn.state,
      managerCallStateAfter: manager.getCallState(),
      replayHeldAfter: manager.delegation.replayHeld(),
      d2: { id: D2, attachedSeenAt: state.d2.attachedSeenAt, injectedAt: state.d2.injectedAt, task: summarizeTask(rc.d2Task), appends: d2Appends, firstAppendMs: firstD2Append?.ms ?? null, firstAppendAtReplayHeld: firstD2Append ? d2Appends.length > 0 && firstD2Append.ms < (rc.reconfiguredAt ?? Infinity) : null },
      framesDuringReconnect: frames.filter((f) => rc.terminatedAt !== null && f.ms >= rc.terminatedAt).slice(0, 14),
      outboundDuringReconnect: outbound.filter((o) => rc.terminatedAt !== null && o.ms >= rc.terminatedAt).slice(0, 22),
      socketCloseEvents: events.filter((e) => e.kind === 'socket-close'),
      outboxPendingAfterReconnect: pendingSummary(pendingAfter),
      managerStatesDuringReconnect: events.filter((e) => e.kind === 'mgr-state' && e.ms >= rc.terminatedAt).map((e) => ({ ms: e.ms, state: e.state })),
    };
    out.evidence.reconnect = details;
    const heldObserved = rc.replayTransitions.some((t) => t.held === true);
    const released = rc.replayTransitions.length > 0 && rc.replayTransitions[rc.replayTransitions.length - 1].held === false && manager.delegation.replayHeld() === false;
    const d2AfterReconfigure = allOutboundD2.length === 0 || firstD2Append.ms >= rc.reconfiguredAt;
    check('reconnect.same-session', rc.attachedInfo?.sameSession === true && rc.reconnectedInfo?.sameSession === true && conn.sessionId === originalSessionId, `original=${originalSessionId} after=${conn.sessionId} attached.sameSession=${rc.attachedInfo?.sameSession} reconnected.sameSession=${rc.reconnectedInfo?.sameSession}`);
    check('reconnect.attach-requested-original-sessionId', rc.attachedInfo?.requestedSessionId === originalSessionId, `requested=${rc.attachedInfo?.requestedSessionId}`);
    check('reconnect.reconfigured-ok', state.configureCalls.length >= 2 && state.configureCalls[1].ok === true, state.configureCalls[1] ? `configure#2 ${state.configureCalls[1].ms}ms ok=${state.configureCalls[1].ok}` : 'no second configure call');
    check('reconnect.reconnected-event-received', Boolean(rc.reconnectedAt), `reconnected at +${rc.reconnectedAt !== null ? rc.reconnectedAt - rc.terminatedAt : '?'}ms after terminate, attached at +${rc.attachedAt !== null ? rc.attachedAt - rc.terminatedAt : '?'}ms`);
    check('reconnect.replay-barrier-held', heldObserved, rc.replayTransitions.map((t) => `${t.ms}:${t.held}`).join(' → '));
    check('reconnect.replay-released-after-configure', released, `replayHeld()=${manager.delegation.replayHeld()} transitions=${JSON.stringify(rc.replayTransitions)}`);
    check('reconnect.d2-append-not-before-release', d2AfterReconfigure && Boolean(firstD2Append), `firstD2AppendMs=${firstD2Append?.ms ?? null} reconfiguredAt=${rc.reconfiguredAt}`);
    ensure(rc.attachedInfo?.sameSession === true && rc.reconnectedInfo?.sameSession === true, 'reconnect did not report sameSession');
    ensure(state.configureCalls.length >= 2 && state.configureCalls[1].ok === true, 'configure after reconnect failed');
    ensure(manager.delegation.replayHeld() === false, 'replay barrier was not released after reconnect configure');
    return details;
  });

  /* --------------------------- P11-6 credentials ------------------------- */
  await step('P11-6', '凭据工具：concertante_backend_get_credential 开关关→统一拒绝；concertante_backend_request_credential→固定 waiting；toggle 开→返回 fake 明文；MOSS key 永不可读', async () => {
    const getTool = dsh.tools.definitions.get(VOICE_GET_CREDENTIAL_TOOL_NAME);
    const requestTool = dsh.tools.definitions.get(VOICE_REQUEST_CREDENTIAL_TOOL_NAME);
    ensure(getTool && typeof getTool.execute === 'function', 'concertante_backend_get_credential tool definition missing');
    ensure(requestTool && typeof requestTool.execute === 'function', 'concertante_backend_request_credential tool definition missing');
    const execFor = (callId) => ({ agent: dsh.agent('s1'), callId, rootCallId: callId });
    await manager.setCredential(FAKE_CRED_REF, FAKE_CRED_VALUE, false);
    // (1) switch OFF -> uniform refusal
    let off = { refused: false };
    try { const r = await getTool.execute({ ref: FAKE_CRED_REF }, execFor('call_p11_cred_off')); off = { refused: false, returnedValueMatchesFake: r?.value === FAKE_CRED_VALUE, returnedKeys: Object.keys(r ?? {}) }; }
    catch (error) { off = { refused: true, message: scrubText(error?.message ?? String(error)) }; }
    ensure(off.refused === true && off.message === CREDENTIAL_REFUSAL_TEXT, `OFF switch must refuse with uniform text: ${JSON.stringify(off)}`);
    // (2) voice_request_credential -> fixed waiting + reminder
    const beforeReminders = reminderEvents.length;
    const waitResult = await requestTool.execute({ ref: FAKE_CRED_REF, reason: 'p11 smoke：验证语音凭据申请固定返回等待状态' }, execFor('call_p11_cred_req'));
    const pendingAfterRequest = manager.pendingCredentialRequests().map((n) => ({ ref: n.ref, requestId: n.requestId, notifyCount: n.notifyCount, reason: n.reason, caller: n.caller }));
    ensure(waitResult?.status === 'waiting' && waitResult?.message === CREDENTIAL_WAITING_MESSAGE, `request tool must return fixed waiting: ${JSON.stringify(waitResult)}`);
    // (3) toggle ON -> plaintext (fake credentials)
    const toggled = await manager.toggleBackendRead(FAKE_CRED_REF, true);
    ensure(toggled?.allowBackendModelRead === true, 'toggleBackendRead(true) did not enable');
    let on = { returned: false };
    try { const r = await getTool.execute({ ref: FAKE_CRED_REF }, execFor('call_p11_cred_on')); on = { returned: true, valueMatchesFake: r?.value === FAKE_CRED_VALUE, valueLength: typeof r?.value === 'string' ? r.value.length : null, valueSha256_12: typeof r?.value === 'string' ? createHash('sha256').update(r.value).digest('hex').slice(0, 12) : null, returnedKeys: Object.keys(r ?? {}) }; }
    catch (error) { on = { returned: false, error: scrubText(error?.message ?? String(error)) }; }
    ensure(on.returned === true && on.valueMatchesFake === true, `ON switch must return the fake credential plaintext: ${JSON.stringify(on)}`);
    const expectedFakeHash12 = createHash('sha256').update(FAKE_CRED_VALUE).digest('hex').slice(0, 12);
    ensure(on.valueSha256_12 === expectedFakeHash12, 'returned value hash mismatch');
    // (4) MOSS key is never readable even with a switch requested
    let mossKey = { refused: false };
    try { const r = await getTool.execute({ ref: 'MOSS_LIVE_API_KEY' }, execFor('call_p11_cred_moss')); mossKey = { refused: false, returnedKeys: Object.keys(r ?? {}) }; }
    catch (error) { mossKey = { refused: true, message: scrubText(error?.message ?? String(error)) }; }
    ensure(mossKey.refused === true && mossKey.message === CREDENTIAL_REFUSAL_TEXT, 'MOSS_LIVE_API_KEY must always be refused');
    const auditEntries = logs.filter((l) => l.message.includes('credential audit'));
    const auditLeak = auditEntries.some((l) => JSON.stringify(l).includes(FAKE_CRED_VALUE));
    const details = {
      off: { ...off, expected: CREDENTIAL_REFUSAL_TEXT },
      request: { result: waitResult, reminders: reminderEvents.slice(beforeReminders), pendingAfterRequest },
      toggle: toggled,
      on: { ...on, expectedFakeHash12, scrubWorks: manager.scrub(`x ${FAKE_CRED_VALUE}`) === 'x <redacted>' },
      mossKeyRefusal: mossKey,
      pendingAfterAuthorisedRead: manager.pendingCredentialRequests().map((n) => n.ref),
      audit: { count: auditEntries.length, leakFakeValue: auditLeak, messages: auditEntries.map((e) => ({ ms: e.ms, level: e.level, message: e.message })) },
      fakeCredentialSource: 'fake ctx.credentials map (not a real secret)',
    };
    out.evidence.credentials = details;
    check('credentials.get-off-refused-uniformly', off.refused === true && off.message === CREDENTIAL_REFUSAL_TEXT, off.message);
    check('credentials.request-fixed-waiting', waitResult?.status === 'waiting' && waitResult?.message === CREDENTIAL_WAITING_MESSAGE, JSON.stringify(waitResult));
    check('credentials.request-reminder-pushed', reminderEvents.length === beforeReminders + 1 && pendingAfterRequest.some((p) => p.ref === FAKE_CRED_REF), `reminders=${JSON.stringify(reminderEvents.slice(beforeReminders))}`);
    check('credentials.get-on-returns-fake-plaintext', on.returned === true && on.valueMatchesFake === true, `valueSha256_12=${on.valueSha256_12} (matches=${on.valueSha256_12 === expectedFakeHash12})`);
    check('credentials.moss-key-never-readable', mossKey.refused === true && mossKey.message === CREDENTIAL_REFUSAL_TEXT, mossKey.message);
    check('credentials.audit-no-plaintext', auditLeak === false, `audit entries=${auditEntries.length}`);
    check('credentials.value-remembered-by-scrubber', details.on.scrubWorks === true, 'manager.scrub hides the plaintext after the authorised read');
    return details;
  });

  /* --------------------------- P11-7 stopCall ---------------------------- */
  await step('P11-7', 'stopCall 优雅挂断：session.close → session.closed(usage) → WS 1000；call 记录结束；本地状态 idle', async () => {
    const callId = snap?.callId ?? null;
    const t0 = ms();
    const stopResult = await manager.stopCall();
    const stopMs = ms() - t0;
    const closeOut = outbound.find((o) => o.action === 'session.close') ?? null;
    const closedFrame = frames.find((f) => f.action === 'session.closed') ?? null;
    const callRecord = callId ? await store.getCall(callId) : null;
    const pending = await store.pendingAll();
    const details = {
      callId, stopResult: safeJson(stopResult), stopMs,
      closeOutbound: closeOut ? { ms: closeOut.ms } : null,
      sessionClosedFrame: closedFrame ? { ms: closedFrame.ms, data: closedFrame.data } : null,
      socketCloseEvents: events.filter((e) => e.kind === 'socket-close'),
      closeCalls: state.closeCalls,
      callRecord: callRecord ? { callId: callRecord.callId, startedAt: callRecord.startedAt, endedAt: callRecord.endedAt ?? null, taskIds: callRecord.taskIds ?? [], targetSessionIds: callRecord.targetSessionIds ?? [] } : null,
      callStateAfter: manager.getCallState(), isCallLiveAfter: manager.isCallLive(), hubCurrentAfter: manager.hub.current === null ? null : 'present',
      outboxPendingAfterStop: pendingSummary(pending),
      lastError: manager.lastError ?? null,
      managerStatesDuringStop: events.filter((e) => e.kind === 'mgr-state' && e.ms >= t0).map((e) => ({ ms: e.ms, state: e.state })),
    };
    out.evidence.stop = details;
    check('stop.result-graceful', stopResult?.stopped === true && stopResult?.state === 'idle' && stopResult?.graceful === true && stopResult?.sessionClosed === true && stopResult?.forced === false, JSON.stringify({ stopped: stopResult?.stopped, state: stopResult?.state, graceful: stopResult?.graceful, sessionClosed: stopResult?.sessionClosed, forced: stopResult?.forced }));
    check('stop.session.close-sent', Boolean(closeOut), closeOut ? `ms=${closeOut.ms}` : 'missing');
    check('stop.session.closed-usage-received', Boolean(closedFrame) && typeof closedFrame.data?.usage === 'object' && closedFrame.data?.usage !== null, closedFrame ? JSON.stringify(closedFrame.data?.usage) : 'missing');
    check('stop.ws-close-1000', events.some((e) => e.kind === 'socket-close' && e.code === 1000), events.filter((e) => e.kind === 'socket-close').map((e) => `${e.code}@${e.ms}ms`).join(','));
    check('stop.call-record-ended', Boolean(callRecord) && typeof callRecord.endedAt === 'number', callRecord ? `endedAt=${callRecord.endedAt} taskIds=${JSON.stringify(callRecord.taskIds)}` : 'no record');
    check('stop.state-idle-idle', manager.getCallState() === 'idle' && manager.isCallLive() === false && manager.hub.current === null, `state=${manager.getCallState()}`);
    ensure(stopResult?.stopped === true && stopResult?.state === 'idle', 'stopCall did not report stopped/idle');
    ensure(stopResult?.graceful === true && stopResult?.sessionClosed === true && stopResult?.forced === false, `stopCall not graceful: ${JSON.stringify(stopResult)}`);
    return details;
  });
} catch (error) {
  out.fatal = { ms: ms(), name: error?.name ?? null, message: scrubText(error?.message ?? String(error)), stack: scrubText(String(error?.stack ?? '').split('\n').slice(0, 8).join('\n')) };
  log('FATAL', out.fatal.message);
} finally {
  /* --------------------------- cleanup ---------------------------------- */
  try {
    if (manager && manager.isCallLive()) {
      const stopFallback = await manager.stopCall();
      out.fallbackStop = safeJson(stopFallback);
    }
  } catch (error) { out.fallbackStopError = scrubText(error?.message ?? String(error)); }
  try {
    if (manager) {
      const t = ms();
      await manager.dispose();
      out.dispose = { ok: true, ms: ms() - t };
    }
  } catch (error) { out.dispose = { ok: false, error: scrubText(error?.message ?? String(error)) }; }
  try { if (store) await store.dispose(); } catch (error) { out.storeDisposeError = scrubText(error?.message ?? String(error)); }
  try { if (mockServer) await mockServer.close(); } catch { /* ignore */ }
}

/* -------------------------------------------------------------------------- */
/* Summary + artifacts                                                        */
/* -------------------------------------------------------------------------- */
out.endedAt = nowIso();
out.totalMs = ms();
const lastTasks = [];
try {
  // store may already be disposed; read the persisted tasks snapshot captured before dispose if available.
  if (out.evidence.delegation1?.task) lastTasks.push(out.evidence.delegation1.task);
  if (out.evidence.reconnect?.d2Task) lastTasks.push(summarizeTask(out.evidence.reconnect.d2Task));
} catch { /* ignore */ }
out.summary = {
  mode,
  fatal: out.fatal ? out.fatal.message : null,
  totalMs: out.totalMs,
  steps: out.steps.map((s) => ({ id: s.id, ok: s.ok, ms: s.ms, error: s.error?.message ?? null })),
  checksPassed: out.checks.filter((c) => c.ok).length,
  checksFailed: out.checks.filter((c) => !c.ok).map((c) => ({ name: c.name, detail: c.detail })),
  keyEvidence: {
    configure: out.evidence.configure ? {
      configureMs: out.evidence.configure.configureCalls?.[0]?.ms ?? null,
      configureOk: out.evidence.configure.configureCalls?.[0]?.ok ?? null,
      sessionUpdatedAck: out.evidence.configure.sessionUpdate?.ackData ?? null,
      sentTools: out.evidence.configure.sessionUpdate?.sentTools ?? null,
      echoTools: out.evidence.configure.sessionUpdate?.echoTools ?? null,
      mediaAckedSampleRate: out.evidence.configure.mediaConfigure?.ackedOutputSampleRate ?? null,
      outputSampleRateLabel: out.evidence.configure.outputSampleRateLabelAfterConfigure ?? null,
      callState: out.evidence.configure.managerCallState ?? null,
    } : null,
    delegation1: out.evidence.delegation1 ? {
      delegationId: out.evidence.delegation1.delegationId,
      taskStatus: out.evidence.delegation1.task?.status ?? null,
      result: out.evidence.delegation1.task?.result ?? null,
      appends: (out.evidence.delegation1.appends ?? []).map((a) => ({ action: a.action, status: a.status, outcome: a.outcome, rttMs: a.rttMs ?? null, rejectCode: a.rejectCode ?? null, contentPreview: a.contentPreview })),
      outboxPending: (out.evidence.delegation1.outboxPendingAfterSettle ?? []).length,
    } : null,
    tool: out.evidence.tool ? {
      callId: out.evidence.tool.callId,
      submittedChars: out.evidence.tool.toolSubmission?.outputChars ?? null,
      submittedOk: out.evidence.tool.toolSubmission?.ok ?? null,
      echoReceived: Boolean(out.evidence.tool.echoFrame),
      responseCreateSent: Boolean(out.evidence.tool.responseCreate),
      errorFrames: out.evidence.tool.errorFramesAfterInjection ?? [],
    } : null,
    audio: out.evidence.audio ? {
      sent: out.evidence.audio.sent, gatewaySized: out.evidence.audio.gatewaySized, outputSampleRateLabel: out.evidence.audio.outputSampleRateLabel,
      micStateSentByPlugin: out.evidence.audio.micStateSentByPlugin, mediaModeSentByPlugin: out.evidence.audio.mediaModeSentByPlugin,
      downlinkBinaryCount: out.evidence.audio.binaryDownlinkCount, audioContextCount: out.evidence.audio.audioContextCount, interpretation: out.evidence.audio.interpretation,
    } : null,
    reconnect: out.evidence.reconnect ? {
      originalSessionId: out.evidence.reconnect.originalSessionId,
      sessionIdAfter: out.evidence.reconnect.sessionIdAfter,
      attachedInfo: out.evidence.reconnect.attachedInfo,
      reconnectedInfo: out.evidence.reconnect.reconnectedInfo,
      configure2: out.evidence.reconnect.configureCalls?.[1] ?? null,
      replayTransitions: out.evidence.reconnect.replayTransitions,
      replayHeldAfter: out.evidence.reconnect.replayHeldAfter,
      d2: { id: out.evidence.reconnect.d2?.id, injectedAt: out.evidence.reconnect.d2?.injectedAt ?? null, firstAppendMs: out.evidence.reconnect.d2?.firstAppendMs ?? null, taskStatus: out.evidence.reconnect.d2?.task?.status ?? null, appends: (out.evidence.reconnect.d2?.appends ?? []).map((a) => ({ status: a.status, outcome: a.outcome, rttMs: a.rttMs ?? null, rejectCode: a.rejectCode ?? null })) },
    } : null,
    credentials: out.evidence.credentials ? {
      offRefused: out.evidence.credentials.off?.refused === true, offMessage: out.evidence.credentials.off?.message ?? null,
      requestResult: out.evidence.credentials.request?.result ?? null,
      requestReminder: out.evidence.credentials.request?.reminders?.[0] ?? null,
      onReturnedFake: out.evidence.credentials.on?.valueMatchesFake === true, onValueLength: out.evidence.credentials.on?.valueLength ?? null,
      mossKeyRefused: Boolean(out.evidence.credentials.mossKeyRefusal?.refused), auditLeak: out.evidence.credentials.audit?.leakFakeValue ?? null,
      pendingAfterAuthorisedRead: out.evidence.credentials.pendingAfterAuthorisedRead ?? null,
    } : null,
    stop: out.evidence.stop ? {
      stopResult: out.evidence.stop.stopResult, stopMs: out.evidence.stop.stopMs,
      sessionClosedUsage: out.evidence.stop.sessionClosedFrame?.data?.usage ?? null,
      socketCloseEvents: out.evidence.stop.socketCloseEvents,
      callRecordEndedAt: out.evidence.stop.callRecord?.endedAt ?? null,
      outboxPendingAfterStop: (out.evidence.stop.outboxPendingAfterStop ?? []).length,
    } : null,
  },
  processIssues: out.processIssues,
  warnings: out.warnings,
  dispose: out.dispose ?? null,
  artifact: { json: null, log: null },
};

/* --------------------------- secret scan + write -------------------------- */
out.logLines = consoleLines.slice();
out.logs = logs;
let rawJson = '';
try { rawJson = JSON.stringify(out); } catch { rawJson = ''; }
const rawScan = {
  apiKeyLiteralInRaw: Boolean(apiKey) && rawJson.includes(apiKey),
  fakeCredentialInRaw: rawJson.includes(FAKE_CRED_VALUE),
  bearerValueInRaw: /Bearer\s+(?!<redacted>)[A-Za-z0-9._~+/=-]+/.test(rawJson),
};
function serialiseSafe(value) {
  let text = JSON.stringify(value, null, 2);
  if (apiKey) text = text.split(apiKey).join('<redacted>');
  text = text.split(FAKE_CRED_VALUE).join('<redacted-fake-credential>');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer <redacted>');
  return text;
}
out.summary.secretScan = { ...rawScan, rawScannedBeforeScrubbing: true };
const jsonText = serialiseSafe(out);
const logText = `${scrubText(consoleLines.join('\n'))}\n`;
out.summary.secretScan.writtenJsonContainsApiKey = jsonText.includes(apiKey);
out.summary.secretScan.writtenJsonContainsFakeCredential = jsonText.includes(FAKE_CRED_VALUE);
mkdirSync(OUT_ROOT, { recursive: true });
const written = [];
for (const dir of [OUT_ROOT, PROBE_OUT_DIR]) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const jsonPath = join(dir, `${ARTIFACT_NAME}.json`);
  const logPath = join(dir, `${ARTIFACT_NAME}.log`);
  try {
    writeFileSync(jsonPath, jsonText, 'utf8');
    writeFileSync(logPath, logText, 'utf8');
    written.push({ jsonPath, logPath });
  } catch (error) { console.error('artifact write failed in', dir, error?.message ?? error); }
}
try {
  // The temp JsonStore data directory is removed after artifacts are written.
  if (dataDir) await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
} catch { /* ignore */ }

log('\n===== P11 SUMMARY =====');
log(`mode=${out.summary.mode} fatal=${out.summary.fatal ?? 'none'} totalMs=${out.summary.totalMs}`);
for (const s of out.summary.steps) log(`  ${s.ok ? 'PASS' : 'FAIL'} ${s.id} ${s.ms}ms${s.error ? ' — ' + s.error : ''}`);
log(`checks: ${out.summary.checksPassed} passed, ${out.summary.checksFailed.length} failed${out.summary.checksFailed.length ? ' → ' + out.summary.checksFailed.map((c) => c.name).join(', ') : ''}`);
log(`keyEvidence: ${JSON.stringify(out.summary.keyEvidence)}`);
log(`secretScan: ${JSON.stringify(out.summary.secretScan)}`);
log(`artifacts: ${written.map((w) => w.jsonPath).join(' | ')}`);
const finalLogText = `${scrubText(consoleLines.join('\n'))}\n`;
for (const w of written) { try { writeFileSync(w.logPath, finalLogText, 'utf8'); } catch { /* ignore */ } }
process.exit(out.fatal ? 1 : 0);
