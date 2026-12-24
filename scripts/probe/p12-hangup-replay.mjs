// P12 — graceful hang-up (`session.close` -> `session.closed` -> WS close 1000) then reconnect + replay.
// Real service, single upstream connection at a time, raw WS (no SDK bridge).
//
// Cases:
//   H1  core: new session S -> real delegation D -> acknowledged thinking in_progress E1
//       -> session.close -> offline 5s -> new WS attach {session_id:S,memory_scope:'user',delegation:{type:'client'}}
//       -> record returned session_id / follow-up frames -> (if same id) new event_id thinking in_progress,
//          then new event_id commentary completed final; observe ack/error + response.created / audio run.
//   H2  replay old event ids: acknowledged E1 replayed verbatim after reconnect + a frame U1 that was sent
//       right before session.close without waiting for its ack; then a brand-new event id to test liveness.
//   H3  replay a confirmed final F (acked + response.created before hang-up) after reconnect; then a new
//       event_id commentary in_progress to see whether D is terminal.
//   H4  final F sent then session.close immediately without waiting for ack; after reconnect replay F with the
//       same event_id; then a new event_id commentary in_progress to see whether D is terminal.
//   H5  offline duration variants of H1: 5s (=H1), 30s, and optional 90s (`--with-90s` or P12_WITH_90S=1).
//
// Flags:
//   --only H1,H2,H3,H4,H5_30   run only these cases
//   --with-90s                 also run H5_90 (adds ~90s offline + handshake)
//   --artifact <base>          override artifact base name (default p12-hangup-replay; saved under scripts/probe/out/)
//
// SECURITY: key is read from repo-root .env at runtime only; artifacts are written through saveArtifact()
// which applies redact() to every string/field. Console output only prints IDs/actions/error codes.
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16,
  saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, summarizeOutbound, PROBE_USER,
} from './lib.mjs';

const cfg = getConfig();
const CONNECT_DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const INSTRUCTIONS = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';
const INSTRUCTIONS_RETRY = '你是语音助手。只要用户说“派发一个后台任务”，你必须立刻创建一个 client delegation 后台任务，不要自己写诗、不要自己回答、不要提问或解释。';
const INSTRUCTIONS_RETRY2 = '这是强制要求：用户只要提到“后台任务”，你必须先调用客户端委派（client delegation）创建后台任务，绝对不要自己完成计算、写诗或数数，也不要先提问。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const audioDir = join(OUT_DIR, 'audio');

const args = process.argv.slice(2);
const ONLY = (() => {
  const i = args.indexOf('--only');
  if (i >= 0 && args[i + 1]) return args[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
  const eq = args.find((a) => a.startsWith('--only='));
  return eq ? eq.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : null;
})();
const WITH_90S = args.includes('--with-90s') || process.env.P12_WITH_90S === '1';
const selected = (name) => !ONLY || ONLY.includes(name);
// Artifact base name (default p12-hangup-replay -> scripts/probe/out/p12-hangup-replay.json).
// `--artifact p12-hangup-replay-h5-90` lets an optional partial rerun (e.g. --only H5_90 --with-90s) keep its own file.
const ARTIFACT = (() => {
  const eq = args.find((a) => a.startsWith('--artifact='));
  const i = args.indexOf('--artifact');
  const raw = eq ? eq.slice('--artifact='.length) : (i >= 0 ? args[i + 1] : 'p12-hangup-replay');
  return String(raw || 'p12-hangup-replay').replace(/\.json$/i, '');
})();

const out = {
  probe: 'P12',
  title: '挂断重放：session.close 后原 session_id 重连、旧 delegation、旧/新 event_id 与已确认/未确认 final 重放',
  sdkVersion: SDK_VERSION,
  startedAt: nowIso(),
  environment: {
    node: process.version, platform: process.platform, modelRequested: cfg.model, url: cfg.url,
    user: PROBE_USER, args, only: ONLY, with90s: WITH_90S,
  },
  instructions: { first: INSTRUCTIONS, retry: INSTRUCTIONS_RETRY, retry2: INSTRUCTIONS_RETRY2 },
  cases: {},
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** All inbound JSON frames from event index `sinceIdx`, with audio-context frames collapsed out. */
function projectEvents(c, sinceIdx = 0) {
  return c.events.slice(sinceIdx)
    .filter((e) => e.frame?.action !== 'response.audio.context')
    .map((e) => ({ ms: e.ms, t: e.t, action: e.frame?.action ?? e.frame?.type ?? null, data: e.frame?.data ?? null }));
}

function allFramesCompact(c, sinceIdx = 0) {
  return c.events.slice(sinceIdx).map((e) => ({ ms: e.ms, t: e.t, action: e.frame?.action ?? null, data: e.frame?.data ?? null }));
}

/** Timeline without per-20ms binary frame entries (binary frames are only counted). */
function nonBinaryTimeline(c) {
  if (!c) return [];
  return c.timeline.filter((e) => e.kind !== 'binary');
}

function binarySummary(c) {
  if (!c) return null;
  const outBin = c.timeline.filter((e) => e.dir === 'out' && e.kind === 'binary');
  const inBin = c.binary;
  return {
    outboundFrames: outBin.length,
    outboundBytes: outBin.reduce((a, e) => a + (e.bytes ?? 0), 0),
    inboundFrames: inBin.length,
    inboundBytes: inBin.reduce((a, e) => a + (e.size ?? 0), 0),
  };
}

/** Counts + per-run detail for response.* / output.transcript.* frames since an event index / elapsed-ms mark. */
function runSummary(c, { sinceIdx = 0, sinceMs = 0 } = {}, playback = null) {
  const evs = c.events.slice(sinceIdx);
  const by = (action) => evs.filter((e) => e.frame?.action === action);
  const created = by('response.created').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null, kind: e.frame.data?.kind ?? null }));
  const audioStarted = by('response.audio.started').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null }));
  const audioDone = by('response.audio.done').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null }));
  const responseEnded = by('response.ended').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null, status: e.frame.data?.status ?? null, item_id: e.frame.data?.item_id ?? null }));
  const responseDone = by('response.done').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null }));
  const interrupted = by('response.interrupted').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, data: e.frame.data ?? null }));
  const audioStop = by('response.audio.stop').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, data: e.frame.data ?? null }));
  const transcriptDone = by('output.transcript.done').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, text: e.frame.data?.text ?? null }));
  const transcriptUpdated = by('output.transcript.updated').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, text: e.frame.data?.text ?? null }));
  const errorFrames = by('error').map((e) => ({ ms: e.ms, t: e.t, data: e.frame.data ?? null }));
  const contexts = playback ? playback.contexts.filter((x) => x.ms >= sinceMs) : [];
  const audio = playback ? playback.audio.filter((x) => x.ms >= sinceMs) : [];
  const allRunIds = [...new Set(
    [...created, ...audioStarted, ...audioDone, ...responseEnded, ...responseDone, ...interrupted, ...audioStop, ...transcriptDone]
      .map((x) => x.run_id).filter(Boolean),
  )];
  const perRun = allRunIds.map((runId) => {
    const mine = (arr) => arr.filter((x) => x.run_id === runId);
    const chunks = contexts.filter((x) => x.run_id === runId);
    const bins = audio.filter((x) => x.ctx?.run_id === runId);
    return {
      run_id: runId,
      counts: {
        created: mine(created).length,
        audioStarted: mine(audioStarted).length,
        audioDone: mine(audioDone).length,
        responseEnded: mine(responseEnded).length,
        responseDone: mine(responseDone).length,
        interrupted: mine(interrupted).length,
        transcriptDone: mine(transcriptDone).length,
        transcriptUpdated: mine(transcriptUpdated).length,
      },
      createdAt: mine(created),
      audioStartedAt: mine(audioStarted),
      audioDoneAt: mine(audioDone),
      responseEndedAt: mine(responseEnded),
      interruptedAt: mine(interrupted),
      transcriptDone: mine(transcriptDone),
      transcriptText: mine(transcriptDone).map((x) => x.text).filter((x) => typeof x === 'string').join(' '),
      audioChunks: bins.length,
      audioBytes: bins.reduce((a, b) => a + (b.size ?? 0), 0),
      firstBinaryAtMs: bins[0]?.ms ?? null,
      lastBinaryAtMs: bins[bins.length - 1]?.ms ?? null,
      audioContexts: chunks.length,
      turn_ids: [...new Set([...mine(created), ...mine(audioStarted), ...mine(responseEnded)].map((x) => x.turn_id).filter((x) => x !== null && x !== undefined))],
    };
  });
  return {
    sinceIdx, sinceMs,
    counts: {
      responseCreated: created.length,
      audioStarted: audioStarted.length,
      audioDone: audioDone.length,
      responseEnded: responseEnded.length,
      responseDone: responseDone.length,
      interrupted: interrupted.length,
      audioStop: audioStop.length,
      outputTranscriptDone: transcriptDone.length,
      audioContexts: evs.filter((e) => e.frame?.action === 'response.audio.context').length,
      inboundBinaryChunks: c.binary.filter((b) => b.ms >= sinceMs).length,
      errors: errorFrames.length,
    },
    createdByRun: created.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    audioStartedByRun: audioStarted.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    audioDoneByRun: audioDone.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    responseEndedByRun: responseEnded.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    uniqueRunIds: allRunIds,
    created, audioStarted, audioDone, responseEnded, responseDone, interrupted, audioStop,
    transcriptDone, transcriptUpdated, errorFrames, perRun,
  };
}

function errorInfo(res) {
  const d = res?.error?.data ?? res?.errorFrame?.data ?? null;
  const e = d?.error ?? d ?? null;
  return { code: e?.code ?? null, message: e?.message ?? null, client_event_id: e?.client_event_id ?? null, data: d };
}

function briefResult(res) {
  if (!res) return null;
  return {
    result: res.result,
    elapsedMs: res.elapsedMs ?? null,
    ackAction: res.ack?.action ?? null,
    ackMatchingEventId: res.ack ? res.ack.data?.client_event_id === res.request?.event_id : null,
    ackData: res.ack?.data ?? null,
    errorCode: res.error ? errorInfo(res).code : null,
    errorData: res.error?.data ?? null,
    closed: res.closed ?? null,
  };
}

/**
 * Send one append frame and wait for its ack (expected action, client_event_id match) or an error frame.
 * Captures every frame that arrived in the window (not only the ack/error).
 */
async function appendAndWait(c, frame, { expectAckAction, timeoutMs = 6000, matchAckEventId = true, matchErrorEventId = true, note } = {}) {
  const snapIdx = c.events.length;
  const sentAt = nowIso();
  const sentMs = c.elapsed();
  c.sendJson(frame, note ?? `P12:${frame.action}:${frame.status ?? ''}`);
  let ackEv = null; let errEv = null; let closed = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const evs = c.events.slice(snapIdx);
    ackEv = evs.find((e) => e.frame?.action === expectAckAction && (!matchAckEventId || e.frame.data?.client_event_id === frame.event_id)) ?? null;
    if (ackEv) break;
    errEv = evs.find((e) => {
      if (e.frame?.action !== 'error') return false;
      const ceid = e.frame.data?.error?.client_event_id;
      if (!matchErrorEventId) return true;
      return ceid === undefined || ceid === null || ceid === frame.event_id;
    }) ?? null;
    if (errEv) break;
    if (c.closeInfo) { closed = c.closeInfo; break; }
    await sleep(25);
  }
  // If we timed out, re-read the frames that did arrive for reporting.
  const evs = c.events.slice(snapIdx);
  ackEv = ackEv ?? evs.find((e) => e.frame?.action === expectAckAction && (!matchAckEventId || e.frame.data?.client_event_id === frame.event_id)) ?? null;
  errEv = errEv ?? evs.find((e) => {
    if (e.frame?.action !== 'error') return false;
    const ceid = e.frame.data?.error?.client_event_id;
    if (!matchErrorEventId) return true;
    return ceid === undefined || ceid === null || ceid === frame.event_id;
  }) ?? null;
  const req = {
    action: frame.action, event_id: frame.event_id, delegation_id: frame.delegation_id, status: frame.status ?? null,
    content: frame.content ?? null, contentChars: typeof frame.content === 'string' ? Array.from(frame.content).length : null,
  };
  return {
    sentAt, sentMs, elapsedMs: c.elapsed() - sentMs,
    request: req,
    result: errEv ? 'error' : ackEv ? 'acked' : closed ? 'closed' : 'timeout',
    ack: ackEv ? { ms: ackEv.ms, t: ackEv.t, action: ackEv.frame.action, data: ackEv.frame.data ?? null } : null,
    error: errEv ? { ms: errEv.ms, t: errEv.t, action: 'error', data: errEv.frame.data ?? null } : null,
    ackEventIdMatches: ackEv ? ackEv.frame.data?.client_event_id === frame.event_id : null,
    errorClientEventIdMatches: errEv ? (errEv.frame.data?.error?.client_event_id === frame.event_id) : null,
    ackLatencyMs: ackEv ? ackEv.ms - sentMs : null,
    errorLatencyMs: errEv ? errEv.ms - sentMs : null,
    closed: closed ?? null,
    windowFrames: projectEvents(c, snapIdx),
  };
}

/** Poll until a frame with `action` arrives at/after event index `sinceIdx`; returns {event, waitedMs} or null. */
async function waitForActionFrom(c, sinceIdx, action, timeoutMs = 7000) {
  const start = c.elapsed();
  while (c.elapsed() - start < timeoutMs) {
    const ev = c.events.slice(sinceIdx).find((e) => e.frame?.action === action);
    if (ev) return { event: ev, waitedMs: c.elapsed() - start };
    if (c.closeInfo) break;
    await sleep(40);
  }
  return { event: null, waitedMs: c.elapsed() - start };
}

/** Wait until no new inbound frame has arrived for quietMs (bounded by maxMs). */
async function waitQuiet(c, { quietMs = 2200, maxMs = 18000, minWaitMs = 0 } = {}) {
  const start = c.elapsed();
  let lastCount = c.events.length;
  let lastChangeMs = c.elapsed();
  while (c.elapsed() - start < maxMs) {
    await sleep(100);
    if (c.events.length !== lastCount) { lastCount = c.events.length; lastChangeMs = c.elapsed(); }
    if (c.closeInfo) break;
    if (c.elapsed() - start >= minWaitMs && c.elapsed() - lastChangeMs >= quietMs) break;
  }
  return { waitedMs: c.elapsed() - start, quietForMs: c.elapsed() - lastChangeMs, isQuiet: c.elapsed() - lastChangeMs >= quietMs };
}

/** connect + attach a brand-new session, set protocol mode + instructions, install playback ack, enable mic. */
async function openNewSession(client, rec, { connectLogKey = 'connectAttempts', instructions = INSTRUCTIONS } = {}) {
  const attempts = [];
  rec[connectLogKey] = attempts;
  await connectWithRetry(client, {}, { delays: CONNECT_DELAYS, log: (x) => { attempts.push(x); log('connect', JSON.stringify(x)); } });
  const a = await attach(client, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  rec.originalAttach = a;
  if (a.frame?.action !== 'session_attached') throw new Error(`initial attach failed: ${JSON.stringify(redact(a.frame ?? a, cfg.apiKey)).slice(0, 300)}`);
  const S = a.frame.data.session_id;
  rec.requestedSessionId = null; // brand-new session requested (no session_id in attach)
  rec.originalSessionId = S;
  client.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  client.sendJson({ action: 'session.update', session: { instructions } });
  const upd = await client.waitFor((f) => f?.action === 'session.updated' || f?.action === 'error', 6000, { label: 'session.updated' }).catch((e) => ({ error: e.message }));
  rec.sessionUpdated = upd.frame ?? upd;
  const playback = autoAckPlayback(client);
  client.sendJson({ action: 'mic_state', enabled: true });
  await sleep(250);
  return { sessionId: S, playback, attachResult: a };
}

/**
 * Trigger a real client delegation by streaming speech. First attempt: p7_task.wav with the standard instruction.
 * If the model does not emit session.delegation.created within the wait window, retry with stronger wording
 * (session.update) + p5_task.wav, then a second retry with forceful wording + p6_cancel.wav. The model is
 * non-deterministic about delegating; if none of the real attempts yields a delegation the case is recorded as
 * blocked (never fabricated). Returns {created, delegationId} or {created:null, delegationId:null}.
 */
async function triggerDelegation(c, rec) {
  const tries = [
    { file: 'p7_task.wav', instructions: INSTRUCTIONS, note: 'first wording: p7_task.wav' },
    { file: 'p5_task.wav', instructions: INSTRUCTIONS_RETRY, note: 'retry 1: stronger instruction + p5_task.wav' },
    { file: 'p6_cancel.wav', instructions: INSTRUCTIONS_RETRY2, note: 'retry 2: forceful instruction + p6_cancel.wav' },
  ];
  rec.delegationTrigger = [];
  for (let i = 0; i < tries.length; i++) {
    const t = tries[i];
    if (i > 0) {
      // Let whatever the model said instead of delegating finish before re-instruction + next utterance.
      const preQuiet = await waitQuiet(c, { quietMs: 1300, maxMs: 9000 });
      c.sendJson({ action: 'session.update', session: { instructions: t.instructions } });
      const upd = await c.waitFor((f) => f?.action === 'session.updated' || f?.action === 'error', 6000, { label: 'session.updated(retry)' }).catch((e) => ({ error: e.message }));
      await sleep(300);
      rec.delegationTrigger.push({ attempt: i, note: 'retry instruction sent', preQuiet, sessionUpdated: upd.frame ?? upd });
    }
    const snapIdx = c.events.length;
    const streamStartMs = c.elapsed();
    const st = await streamPcm(c, loadWavPcm16(join(audioDir, t.file)), { taggedV1: true, realtime: true });
    const streamEndMs = c.elapsed();
    log('streamed', t.file, 'frames=', st.framesSent, 'ms=', st.ms, '; waiting for delegation.created…');
    const deadline = c.elapsed() + 30000;
    let created = null;
    while (c.elapsed() < deadline) {
      created = c.events.slice(snapIdx).find((e) => e.frame?.action === 'session.delegation.created') ?? null;
      if (created) break;
      if (c.closeInfo) break;
      await sleep(100);
    }
    rec.delegationTrigger.push({
      attempt: i, file: t.file, note: t.note, streamStartMs, streamEndMs, framesSent: st.framesSent, streamMs: st.ms,
      receivedDelegationCreated: !!created,
      created: created ? { ms: created.ms, t: created.t, frame: created.frame } : null,
    });
    if (created) {
      rec.delegationCreated = { ms: created.ms, t: created.t, frame: created.frame };
      rec.delegationId = created.frame.data?.delegation?.id ?? null;
      rec.delegationObjective = created.frame.data?.objective ?? null;
      log('delegation.created id=', rec.delegationId, 'objective=', JSON.stringify(rec.delegationObjective));
      return { created, delegationId: rec.delegationId };
    }
    log('no delegation.created in attempt', i, '(', t.file, ')');
    await sleep(500);
  }
  return { created: null, delegationId: null };
}

function framesContainingId(c, sinceIdx, eventId) {
  return projectEvents(c, sinceIdx).filter((f) => JSON.stringify(f.data ?? '').includes(eventId));
}

async function bestEffortClose(c, rec, key) {
  if (!c) return;
  try {
    if (c.ws && c.ws.readyState === 1) {
      const ack = await closeSession(c, { timeoutMs: 4000 });
      if (rec && key) rec[key] = ack;
    } else c.terminate();
  } catch (e) { if (rec) rec[`${key ?? 'close'}Error`] = e.message; }
}

// ---------------------------------------------------------------------------
// H1 / H5 — new event ids after reconnect; H5 = offline duration variants of the same flow
// ---------------------------------------------------------------------------
async function hangupNewEventsCase(label, { offlineSec, note }) {
  const rec = out.cases[label] = { label, note, offlineTargetSec: offlineSec, startedAt: nowIso(), phases: {} };
  log(`===== ${label} (offline ${offlineSec}s) =====`);
  let c1 = null; let c2 = null; let playback1 = null; let playback2 = null;
  try {
    c1 = new ProbeClient(`P12-${label}-original`);
    const opened = await openNewSession(c1, rec);
    playback1 = opened.playback;
    const S = opened.sessionId;
    log(label, 'original session', S);
    const trig = await triggerDelegation(c1, rec);
    if (!trig.created) {
      rec.blocked = { reason: 'no_delegation_created_after_retry', message: '模型多次语音请求（p7_task/p5_task/p6_cancel + 加强指令）后均未产生 session.delegation.created；未伪造后续用例' };
      rec.endedAt = nowIso();
      await bestEffortClose(c1, rec, 'originalCloseAck');
      rec.originalCloseInfo = c1.closeInfo;
      log(label, 'BLOCKED: no delegation after retry');
      return rec;
    }
    const D = trig.delegationId;

    // E1: thinking in_progress, wait for ack.
    const frameE1 = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '进度：正在构思关于春天的短诗。', status: 'in_progress' };
    rec.preClose = { E1: await appendAndWait(c1, frameE1, { expectAckAction: 'session.thinking.appended' }) };
    rec.preClose.E1.sentFrame = frameE1;
    log(label, 'E1 before close:', rec.preClose.E1.result, rec.preClose.E1.ackLatencyMs ?? rec.preClose.E1.errorLatencyMs, 'ms');

    // graceful hang-up: session.close -> session.closed -> WS close 1000.
    const preCloseEventIdx = c1.events.length;
    rec.originalCloseAck = redact(await closeSession(c1, { timeoutMs: 5000 }), cfg.apiKey);
    rec.originalCloseInfo = c1.closeInfo;
    rec.preClose.framesDuringClose = projectEvents(c1, preCloseEventIdx);
    playback1.stop(); playback1 = null;
    log(label, 'closed: session.closed=', rec.originalCloseAck?.frame?.data?.session_id ?? null, 'usage=', JSON.stringify(rec.originalCloseAck?.frame?.data?.usage ?? null), 'ws=', JSON.stringify(rec.originalCloseInfo));

    // offline wait measured from completion of WS close.
    const closedAt = Date.now();
    await sleep(Math.max(0, offlineSec * 1000 - (Date.now() - closedAt)));
    rec.offline = { targetSec: offlineSec, observedMs: Date.now() - closedAt, resumeAt: nowIso() };

    // reconnect: new WS, attach original S.
    c2 = new ProbeClient(`P12-${label}-reconnect`);
    const reconnectAttempts = [];
    await connectWithRetry(c2, {}, { delays: CONNECT_DELAYS, log: (x) => { reconnectAttempts.push(x); log(label, 'reconnect', JSON.stringify(x)); } });
    rec.reconnectAttempts = reconnectAttempts;
    playback2 = autoAckPlayback(c2);
    const attachSentAt = nowIso(); const attachSentMs = c2.elapsed();
    const a2 = await attach(c2, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.reconnect = {
      requestedSessionId: S, attachSentAt, attachSentMs, attachResult: a2,
      returnedSessionId: a2.frame?.data?.session_id ?? null,
      sameSession: a2.frame?.action === 'session_attached' && a2.frame.data?.session_id === S,
      atMsAfterClose: Date.now() - closedAt,
    };
    log(label, 'reattach at +' + ((Date.now() - closedAt) / 1000).toFixed(1) + 's: action=', a2.frame?.action ?? null, 'requested=', S, 'returned=', rec.reconnect.returnedSessionId, 'sameSession=', rec.reconnect.sameSession);
    await sleep(1600);
    rec.reconnectFramesEarly = projectEvents(c2, 0);
    rec.reconnectFollowupActions = rec.reconnectFramesEarly.filter((f) => f.action !== 'session_attached').map((f) => f.action);
    rec.reconnectFramesAll = projectEvents(c2, 0);
    log(label, 'frames right after reconnect:', rec.reconnectFramesEarly.map((f) => `${f.action}@${f.ms}`).join(', '));

    const phase = rec.afterReconnect = { performed: false };
    if (a2.frame?.action === 'session_attached') {
      phase.performed = true;
      // New event id, thinking in_progress on old delegation D.
      const frameNewThinking = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '重连后的新进度：正在整理诗句。', status: 'in_progress' };
      phase.newThinking = await appendAndWait(c2, frameNewThinking, { expectAckAction: 'session.thinking.appended' });
      log(label, 'new thinking in_progress:', phase.newThinking.result, phase.newThinking.ack ? 'ack' : JSON.stringify(errorInfo(phase.newThinking)).slice(0, 200));

      // New event id, commentary completed final on old delegation D; watch ack/error + response.created.
      const frameNewFinal = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '任务完成：春天的短诗已经写好，愿你今天心情愉快。', status: 'completed' };
      const snapFinalIdx = c2.events.length; const snapFinalMs = c2.elapsed();
      phase.newFinal = await appendAndWait(c2, frameNewFinal, { expectAckAction: 'session.commentary.appended' });
      log(label, 'new final commentary completed:', phase.newFinal.result, phase.newFinal.ack ? 'ack' : JSON.stringify(errorInfo(phase.newFinal)).slice(0, 200));
      if (phase.newFinal.result === 'acked') {
        const createdWait = await waitForActionFrom(c2, snapFinalIdx, 'response.created', 7000);
        phase.newFinalFirstResponseCreated = createdWait.event ? { ms: createdWait.event.ms, t: createdWait.event.t, data: createdWait.event.frame.data } : null;
        const q = await waitQuiet(c2, { quietMs: 2300, maxMs: 18000 });
        phase.newFinalQuiet = q;
      } else {
        await sleep(800);
      }
      phase.newFinalResponse = runSummary(c2, { sinceIdx: snapFinalIdx, sinceMs: snapFinalMs }, playback2);
      log(label, 'new final -> response.created count=', phase.newFinalResponse.counts.responseCreated, 'runIds=', phase.newFinalResponse.uniqueRunIds.length, 'transcripts=', JSON.stringify(phase.newFinalResponse.perRun.map((r) => r.transcriptText)));
    } else {
      phase.note = 'attach 未返回 session_attached；跳过重连后的 append 用例';
    }

    rec.reconnectFramesAll = projectEvents(c2, 0);
    rec.reconnectRunSummary = runSummary(c2, { sinceIdx: 0, sinceMs: 0 }, playback2);
    if (c2.ws?.readyState === 1) rec.reconnectCloseAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
    rec.reconnectCloseInfo = c2.closeInfo;
    rec.reconnectCloseInfoTiming = { atMsAfterReconnectOpen: c2.closeInfo?.ms ?? null };
    if (playback2) { playback2.stop(); playback2 = null; }
    log(label, 'reconnect close:', JSON.stringify(rec.reconnectCloseInfo));
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 5).join(' | ') };
    log(label, 'ERROR', e.message);
    for (const cc of [c2, c1]) {
      try {
        if (!cc) continue;
        if (cc.ws && cc.ws.readyState === 1) await closeSession(cc, { timeoutMs: 3000 });
        else cc.terminate?.();
      } catch {}
    }
  } finally {
    try { playback1?.stop(); playback2?.stop(); } catch {}
    rec.originalCloseInfo = rec.originalCloseInfo ?? c1?.closeInfo ?? null;
    rec.reconnectCloseInfo = rec.reconnectCloseInfo ?? c2?.closeInfo ?? null;
    rec.timelineOld = nonBinaryTimeline(c1);
    rec.timelineNew = nonBinaryTimeline(c2);
    rec.binarySummary = { original: binarySummary(c1), reconnect: binarySummary(c2) };
    rec.endedAt = nowIso();
    out.artifact = saveArtifact(ARTIFACT, out);
    log(label, 'saved ->', out.artifact);
  }
  await sleep(900);
  return rec;
}

// ---------------------------------------------------------------------------
// H2 — replay old event ids: acknowledged E1 + U1 sent right before close without waiting for ack
// ---------------------------------------------------------------------------
async function h2OldEventReplay() {
  const label = 'H2';
  const rec = out.cases[label] = { label, note: 'E1 已确认 thinking in_progress 原样重放；U1 挂断前刚发出未等 ack 的帧原样重放；再发新 event_id 测试 D 是否仍 active', offlineTargetSec: 5, startedAt: nowIso(), phases: {} };
  log('===== H2 old event_id replay =====');
  let c1 = null; let c2 = null; let playback1 = null; let playback2 = null;
  try {
    c1 = new ProbeClient('P12-H2-original');
    const opened = await openNewSession(c1, rec);
    playback1 = opened.playback;
    const S = opened.sessionId;
    const trig = await triggerDelegation(c1, rec);
    if (!trig.created) {
      rec.blocked = { reason: 'no_delegation_created_after_retry' };
      await bestEffortClose(c1, rec, 'originalCloseAck');
      rec.originalCloseInfo = c1.closeInfo;
      return rec;
    }
    const D = trig.delegationId;

    // E1: acknowledged before hang-up.
    const frameE1 = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '进度：正在构思关于春天的短诗。', status: 'in_progress' };
    rec.preClose = { E1: await appendAndWait(c1, frameE1, { expectAckAction: 'session.thinking.appended' }) };
    rec.preClose.E1.sentFrame = frameE1;
    log('H2 E1 pre-close:', rec.preClose.E1.result, rec.preClose.E1.ackLatencyMs ?? rec.preClose.E1.errorLatencyMs, 'ms');

    // U1: send and do NOT wait for ack — close immediately afterwards.
    const frameU1 = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '进度：正在挑选春天的意象，还没确认这条回执。', status: 'in_progress' };
    const uSnapIdx = c1.events.length; const uSentMs = c1.elapsed(); const uSentAt = nowIso();
    c1.sendJson(frameU1, 'P12:H2:unacked-before-close');
    rec.preClose.U1 = { note: '挂断前刚发出、不等 ack 即 session.close', sentFrame: frameU1, sentAt: uSentAt, sentMs: uSentMs };
    const closeIdx = c1.events.length;
    rec.originalCloseAck = redact(await closeSession(c1, { timeoutMs: 5000 }), cfg.apiKey);
    rec.originalCloseInfo = c1.closeInfo;
    const uWindow = c1.events.slice(uSnapIdx).filter((e) => e.frame?.action !== 'response.audio.context').map((e) => ({ ms: e.ms, t: e.t, action: e.frame?.action ?? null, data: e.frame?.data ?? null }));
    const uAck = c1.events.slice(uSnapIdx).find((e) => e.frame?.action === 'session.thinking.appended' && e.frame.data?.client_event_id === frameU1.event_id) ?? null;
    const uErr = c1.events.slice(uSnapIdx).find((e) => e.frame?.action === 'error' && (e.frame.data?.error?.client_event_id === frameU1.event_id || e.frame.data?.error?.client_event_id === undefined)) ?? null;
    rec.preClose.U1.ackBeforeClose = uAck ? { ms: uAck.ms, t: uAck.t, action: uAck.frame.action, data: uAck.frame.data } : null;
    rec.preClose.U1.errorBeforeClose = uErr ? { ms: uErr.ms, t: uErr.t, action: 'error', data: uErr.frame.data } : null;
    rec.preClose.U1.ackedBeforeSessionClosed = !!uAck;
    rec.preClose.U1.framesFromSendUntilWsClose = uWindow;
    rec.preClose.U1.closeWindowFrames = projectEvents(c1, closeIdx);
    playback1.stop(); playback1 = null;
    log('H2 U1 unacked before close: ackBeforeClose=', !!uAck, 'errorBeforeClose=', !!uErr, 'usage=', JSON.stringify(rec.originalCloseAck?.frame?.data?.usage ?? null), 'ws=', JSON.stringify(rec.originalCloseInfo));

    const closedAt = Date.now();
    await sleep(5000);
    rec.offline = { targetSec: 5, observedMs: Date.now() - closedAt, resumeAt: nowIso() };

    c2 = new ProbeClient('P12-H2-reconnect');
    const reconnectAttempts = [];
    await connectWithRetry(c2, {}, { delays: CONNECT_DELAYS, log: (x) => { reconnectAttempts.push(x); log('H2 reconnect', JSON.stringify(x)); } });
    rec.reconnectAttempts = reconnectAttempts;
    playback2 = autoAckPlayback(c2);
    const a2 = await attach(c2, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.reconnect = {
      requestedSessionId: S, attachSentAt: nowIso(), attachResult: a2,
      returnedSessionId: a2.frame?.data?.session_id ?? null,
      sameSession: a2.frame?.action === 'session_attached' && a2.frame.data?.session_id === S,
      atMsAfterClose: Date.now() - closedAt,
    };
    log('H2 reattach: action=', a2.frame?.action ?? null, 'returned=', rec.reconnect.returnedSessionId, 'sameSession=', rec.reconnect.sameSession);
    await sleep(1600);
    rec.reconnectFramesEarly = projectEvents(c2, 0);
    rec.reconnectFollowupActions = rec.reconnectFramesEarly.filter((f) => f.action !== 'session_attached').map((f) => f.action);

    const phase = rec.afterReconnect = { performed: false };
    if (a2.frame?.action === 'session_attached') {
      phase.performed = true;
      // Replay E1 verbatim (same event_id, same payload) after reconnect.
      phase.replayE1 = await appendAndWait(c2, frameE1, { expectAckAction: 'session.thinking.appended' });
      log('H2 replay E1 same event_id:', phase.replayE1.result, phase.replayE1.ack ? `ack(+${phase.replayE1.ackLatencyMs}ms)` : JSON.stringify(errorInfo(phase.replayE1)).slice(0, 220));
      await sleep(250);
      // Replay U1 verbatim (same event_id, same payload), the frame that was sent just before close without waiting for ack.
      phase.replayU1 = await appendAndWait(c2, frameU1, { expectAckAction: 'session.thinking.appended' });
      log('H2 replay U1 same event_id:', phase.replayU1.result, phase.replayU1.ack ? `ack(+${phase.replayU1.ackLatencyMs}ms)` : JSON.stringify(errorInfo(phase.replayU1)).slice(0, 220));
      await sleep(250);
      // Brand-new event id on the old delegation to see whether D is still active after graceful hang-up + reconnect.
      const frameNew = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '进度：重连后用新 event_id 继续。', status: 'in_progress' };
      phase.newEvent = await appendAndWait(c2, frameNew, { expectAckAction: 'session.thinking.appended' });
      log('H2 new event id after replays:', phase.newEvent.result, phase.newEvent.ack ? 'ack' : JSON.stringify(errorInfo(phase.newEvent)).slice(0, 220));
      await sleep(600);
    } else {
      phase.note = 'attach 未返回 session_attached；跳过重放';
    }
    rec.reconnectFramesAll = projectEvents(c2, 0);
    rec.reconnectRunSummary = runSummary(c2, { sinceIdx: 0, sinceMs: 0 }, playback2);
    if (c2.ws?.readyState === 1) rec.reconnectCloseAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
    rec.reconnectCloseInfo = c2.closeInfo;
    if (playback2) { playback2.stop(); playback2 = null; }
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 5).join(' | ') };
    log('H2 ERROR', e.message);
    for (const cc of [c2, c1]) {
      try { if (!cc) continue; if (cc.ws && cc.ws.readyState === 1) await closeSession(cc, { timeoutMs: 3000 }); else cc.terminate?.(); } catch {}
    }
  } finally {
    try { playback1?.stop(); playback2?.stop(); } catch {}
    rec.originalCloseInfo = rec.originalCloseInfo ?? c1?.closeInfo ?? null;
    rec.reconnectCloseInfo = rec.reconnectCloseInfo ?? c2?.closeInfo ?? null;
    rec.timelineOld = nonBinaryTimeline(c1);
    rec.timelineNew = nonBinaryTimeline(c2);
    rec.binarySummary = { original: binarySummary(c1), reconnect: binarySummary(c2) };
    rec.endedAt = nowIso();
    out.artifact = saveArtifact(ARTIFACT, out);
    log('H2 saved ->', out.artifact);
  }
  await sleep(900);
  return rec;
}

// ---------------------------------------------------------------------------
// H3 — confirmed final replay after reconnect; then new event id to check terminal
// ---------------------------------------------------------------------------
async function h3ConfirmedFinalReplay() {
  const label = 'H3';
  const rec = out.cases[label] = { label, note: '挂断前 final F 已 ack + response.created；等 200ms 后 session.close；重连后原样重放 F 同 event_id；再发新 event_id commentary 看 D 是否 terminal', offlineTargetSec: 5, startedAt: nowIso(), phases: {} };
  log('===== H3 confirmed final replay =====');
  let c1 = null; let c2 = null; let playback1 = null; let playback2 = null;
  try {
    c1 = new ProbeClient('P12-H3-original');
    const opened = await openNewSession(c1, rec);
    playback1 = opened.playback;
    const S = opened.sessionId;
    const trig = await triggerDelegation(c1, rec);
    if (!trig.created) {
      rec.blocked = { reason: 'no_delegation_created_after_retry' };
      await bestEffortClose(c1, rec, 'originalCloseAck');
      rec.originalCloseInfo = c1.closeInfo;
      return rec;
    }
    const D = trig.delegationId;

    const frameF = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '最终结果：春诗已写好——春风吹绿了柳枝，燕子飞回了屋檐。', status: 'completed' };
    const snapIdx = c1.events.length; const snapMs = c1.elapsed();
    const pre = rec.preClose = {};
    pre.F = await appendAndWait(c1, frameF, { expectAckAction: 'session.commentary.appended' });
    pre.F.sentFrame = frameF;
    log('H3 final F ack:', pre.F.result, 'latency=', pre.F.ackLatencyMs ?? pre.F.errorLatencyMs, 'ms');
    if (pre.F.result === 'acked') {
      const cw = await waitForActionFrom(c1, snapIdx, 'response.created', 7000);
      pre.F.responseCreated = cw.event ? { ms: cw.event.ms, t: cw.event.t, data: cw.event.frame.data } : null;
      pre.F.responseCreatedWaitMs = cw.waitedMs;
      log('H3 final F response.created:', pre.F.responseCreated ? pre.F.responseCreated.data?.run_id : 'none', 'at', pre.F.responseCreated?.ms ?? null);
    } else {
      pre.F.responseCreated = null;
    }
    await sleep(200);
    pre.F.framesBeforeClose = projectEvents(c1, snapIdx);
    const closeIdx = c1.events.length;
    rec.originalCloseAck = redact(await closeSession(c1, { timeoutMs: 5000 }), cfg.apiKey);
    rec.originalCloseInfo = c1.closeInfo;
    pre.closeWindowFrames = projectEvents(c1, closeIdx);
    playback1.stop(); playback1 = null;
    log('H3 closed: usage=', JSON.stringify(rec.originalCloseAck?.frame?.data?.usage ?? null), 'ws=', JSON.stringify(rec.originalCloseInfo));

    const closedAt = Date.now();
    await sleep(5000);
    rec.offline = { targetSec: 5, observedMs: Date.now() - closedAt, resumeAt: nowIso() };

    c2 = new ProbeClient('P12-H3-reconnect');
    const reconnectAttempts = [];
    await connectWithRetry(c2, {}, { delays: CONNECT_DELAYS, log: (x) => { reconnectAttempts.push(x); log('H3 reconnect', JSON.stringify(x)); } });
    rec.reconnectAttempts = reconnectAttempts;
    playback2 = autoAckPlayback(c2);
    const a2 = await attach(c2, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.reconnect = {
      requestedSessionId: S, attachSentAt: nowIso(), attachResult: a2,
      returnedSessionId: a2.frame?.data?.session_id ?? null,
      sameSession: a2.frame?.action === 'session_attached' && a2.frame.data?.session_id === S,
      atMsAfterClose: Date.now() - closedAt,
    };
    log('H3 reattach: action=', a2.frame?.action ?? null, 'requested=', S, 'returned=', rec.reconnect.returnedSessionId, 'sameSession=', rec.reconnect.sameSession);
    await sleep(1600);
    rec.reconnectFramesEarly = projectEvents(c2, 0);
    rec.reconnectFollowupActions = rec.reconnectFramesEarly.filter((f) => f.action !== 'session_attached').map((f) => f.action);

    const phase = rec.afterReconnect = { performed: false };
    if (a2.frame?.action === 'session_attached') {
      phase.performed = true;
      // Replay approved/confirmed final F verbatim (same event_id, same payload).
      const replaySnapIdx = c2.events.length; const replaySnapMs = c2.elapsed();
      phase.replayFinal = await appendAndWait(c2, frameF, { expectAckAction: 'session.commentary.appended' });
      log('H3 replay confirmed final same event_id:', phase.replayFinal.result, phase.replayFinal.ack ? `ack(+${phase.replayFinal.ackLatencyMs}ms)` : JSON.stringify(errorInfo(phase.replayFinal)).slice(0, 260));
      if (phase.replayFinal.result === 'acked') {
        const cw = await waitForActionFrom(c2, replaySnapIdx, 'response.created', 6500);
        phase.replayFinalResponseCreated = cw.event ? { ms: cw.event.ms, t: cw.event.t, data: cw.event.frame.data } : null;
        await waitQuiet(c2, { quietMs: 2200, maxMs: 15000 });
      } else {
        await sleep(700);
      }
      phase.replayFinalResponse = runSummary(c2, { sinceIdx: replaySnapIdx, sinceMs: replaySnapMs }, playback2);
      // New event id commentary in_progress to see whether D is terminal.
      await sleep(250);
      const snapIdx2 = c2.events.length; const snapMs2 = c2.elapsed();
      const frameNewCommentary = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '完成后追加的进度：再补充一句。', status: 'in_progress' };
      phase.newCommentaryInProgress = await appendAndWait(c2, frameNewCommentary, { expectAckAction: 'session.commentary.appended' });
      log('H3 new event_id commentary in_progress after replay:', phase.newCommentaryInProgress.result, phase.newCommentaryInProgress.ack ? 'ack' : JSON.stringify(errorInfo(phase.newCommentaryInProgress)).slice(0, 260));
      if (phase.newCommentaryInProgress.result === 'acked') {
        await waitForActionFrom(c2, snapIdx2, 'response.created', 5000);
        await waitQuiet(c2, { quietMs: 2200, maxMs: 15000 });
      } else {
        await sleep(500);
      }
      phase.newCommentaryResponse = runSummary(c2, { sinceIdx: snapIdx2, sinceMs: snapMs2 }, playback2);
    } else {
      phase.note = 'attach 未返回 session_attached；跳过重放';
    }
    rec.reconnectFramesAll = projectEvents(c2, 0);
    rec.reconnectRunSummary = runSummary(c2, { sinceIdx: 0, sinceMs: 0 }, playback2);
    if (c2.ws?.readyState === 1) rec.reconnectCloseAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
    rec.reconnectCloseInfo = c2.closeInfo;
    if (playback2) { playback2.stop(); playback2 = null; }
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 5).join(' | ') };
    log('H3 ERROR', e.message);
    for (const cc of [c2, c1]) {
      try { if (!cc) continue; if (cc.ws && cc.ws.readyState === 1) await closeSession(cc, { timeoutMs: 3000 }); else cc.terminate?.(); } catch {}
    }
  } finally {
    try { playback1?.stop(); playback2?.stop(); } catch {}
    rec.originalCloseInfo = rec.originalCloseInfo ?? c1?.closeInfo ?? null;
    rec.reconnectCloseInfo = rec.reconnectCloseInfo ?? c2?.closeInfo ?? null;
    rec.timelineOld = nonBinaryTimeline(c1);
    rec.timelineNew = nonBinaryTimeline(c2);
    rec.binarySummary = { original: binarySummary(c1), reconnect: binarySummary(c2) };
    rec.endedAt = nowIso();
    out.artifact = saveArtifact(ARTIFACT, out);
    log('H3 saved ->', out.artifact);
  }
  await sleep(900);
  return rec;
}

// ---------------------------------------------------------------------------
// H4 — final sent then session.close immediately without waiting for ack; replay after reconnect
// ---------------------------------------------------------------------------
async function h4UnconfirmedFinalReplay() {
  const label = 'H4';
  const rec = out.cases[label] = { label, note: '发 final F 后立刻 session.close 不等 ack；重连后同 event_id 重放 F；再发新 event_id commentary 看 D 是否 terminal', offlineTargetSec: 5, startedAt: nowIso(), phases: {} };
  log('===== H4 close-window unconfirmed final =====');
  let c1 = null; let c2 = null; let playback1 = null; let playback2 = null;
  try {
    c1 = new ProbeClient('P12-H4-original');
    const opened = await openNewSession(c1, rec);
    playback1 = opened.playback;
    const S = opened.sessionId;
    const trig = await triggerDelegation(c1, rec);
    if (!trig.created) {
      rec.blocked = { reason: 'no_delegation_created_after_retry' };
      await bestEffortClose(c1, rec, 'originalCloseAck');
      rec.originalCloseInfo = c1.closeInfo;
      return rec;
    }
    const D = trig.delegationId;

    const frameF = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '最终结果：春天的诗写好了，愿你今天心情愉快。', status: 'completed' };
    const snapIdx = c1.events.length; const snapMs = c1.elapsed();
    const sentAt = nowIso();
    c1.sendJson(frameF, 'P12:H4:final-then-close-no-wait');
    const sentMs = c1.elapsed();
    // Immediately send session.close without waiting for F's ack.
    rec.originalCloseAck = redact(await closeSession(c1, { timeoutMs: 5000 }), cfg.apiKey);
    rec.originalCloseInfo = c1.closeInfo;
    playback1.stop(); playback1 = null;
    const windowFrames = projectEvents(c1, snapIdx);
    const pre = rec.preClose = {
      F: { sentFrame: frameF, sentAt, sentMs, note: 'final 发出后立即 session.close，未等待 ack' },
      windowFromFinalSendUntilWsClose: windowFrames,
    };
    const ackEv = windowFrames.find((f) => f.action === 'session.commentary.appended' && f.data?.client_event_id === frameF.event_id) ?? null;
    const errEv = windowFrames.find((f) => f.action === 'error' && (f.data?.error?.client_event_id === frameF.event_id || f.data?.error?.client_event_id == null)) ?? null;
    const createdEv = windowFrames.find((f) => f.action === 'response.created') ?? null;
    const closedEv = windowFrames.find((f) => f.action === 'session.closed') ?? null;
    pre.F.ackBeforeClose = ackEv;
    pre.F.errorBeforeClose = errEv;
    pre.F.responseCreatedBeforeClose = createdEv;
    pre.F.sessionClosed = closedEv;
    pre.F.ackedBeforeClose = !!ackEv;
    pre.F.ackBeforeSessionClosed = !!ackEv && !!closedEv && ackEv.ms <= closedEv.ms;
    pre.F.responseCreatedBeforeCloseMs = createdEv?.ms ?? null;
    log('H4 pre-close window: ack=', !!ackEv, 'error=', errEv ? errorInfo({ error: { data: errEv.data } }).code : null, 'response.created=', !!createdEv, 'session.closed=', !!closedEv, 'usage=', JSON.stringify(rec.originalCloseAck?.frame?.data?.usage ?? null), 'ws=', JSON.stringify(rec.originalCloseInfo));

    const closedAt = Date.now();
    await sleep(5000);
    rec.offline = { targetSec: 5, observedMs: Date.now() - closedAt, resumeAt: nowIso() };

    c2 = new ProbeClient('P12-H4-reconnect');
    const reconnectAttempts = [];
    await connectWithRetry(c2, {}, { delays: CONNECT_DELAYS, log: (x) => { reconnectAttempts.push(x); log('H4 reconnect', JSON.stringify(x)); } });
    rec.reconnectAttempts = reconnectAttempts;
    playback2 = autoAckPlayback(c2);
    const a2 = await attach(c2, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.reconnect = {
      requestedSessionId: S, attachSentAt: nowIso(), attachResult: a2,
      returnedSessionId: a2.frame?.data?.session_id ?? null,
      sameSession: a2.frame?.action === 'session_attached' && a2.frame.data?.session_id === S,
      atMsAfterClose: Date.now() - closedAt,
    };
    log('H4 reattach: action=', a2.frame?.action ?? null, 'requested=', S, 'returned=', rec.reconnect.returnedSessionId, 'sameSession=', rec.reconnect.sameSession);
    await sleep(1600);
    rec.reconnectFramesEarly = projectEvents(c2, 0);
    rec.reconnectFollowupActions = rec.reconnectFramesEarly.filter((f) => f.action !== 'session_attached').map((f) => f.action);

    const phase = rec.afterReconnect = { performed: false };
    if (a2.frame?.action === 'session_attached') {
      phase.performed = true;
      const replaySnapIdx = c2.events.length; const replaySnapMs = c2.elapsed();
      phase.replayFinal = await appendAndWait(c2, frameF, { expectAckAction: 'session.commentary.appended' });
      log('H4 replay unconfirmed final same event_id:', phase.replayFinal.result, phase.replayFinal.ack ? `ack(+${phase.replayFinal.ackLatencyMs}ms)` : JSON.stringify(errorInfo(phase.replayFinal)).slice(0, 260));
      if (phase.replayFinal.result === 'acked') {
        const cw = await waitForActionFrom(c2, replaySnapIdx, 'response.created', 6500);
        phase.replayFinalResponseCreated = cw.event ? { ms: cw.event.ms, t: cw.event.t, data: cw.event.frame.data } : null;
        await waitQuiet(c2, { quietMs: 2200, maxMs: 15000 });
      } else {
        await sleep(700);
      }
      phase.replayFinalResponse = runSummary(c2, { sinceIdx: replaySnapIdx, sinceMs: replaySnapMs }, playback2);
      await sleep(250);
      const snapIdx2 = c2.events.length; const snapMs2 = c2.elapsed();
      const frameNewCommentary = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '完成后追加的进度：再补充一句。', status: 'in_progress' };
      phase.newCommentaryInProgress = await appendAndWait(c2, frameNewCommentary, { expectAckAction: 'session.commentary.appended' });
      log('H4 new event_id commentary in_progress after replay:', phase.newCommentaryInProgress.result, phase.newCommentaryInProgress.ack ? 'ack' : JSON.stringify(errorInfo(phase.newCommentaryInProgress)).slice(0, 260));
      if (phase.newCommentaryInProgress.result === 'acked') {
        await waitForActionFrom(c2, snapIdx2, 'response.created', 5000);
        await waitQuiet(c2, { quietMs: 2200, maxMs: 15000 });
      } else {
        await sleep(500);
      }
      phase.newCommentaryResponse = runSummary(c2, { sinceIdx: snapIdx2, sinceMs: snapMs2 }, playback2);
    } else {
      phase.note = 'attach 未返回 session_attached；跳过重放';
    }
    rec.reconnectFramesAll = projectEvents(c2, 0);
    rec.reconnectRunSummary = runSummary(c2, { sinceIdx: 0, sinceMs: 0 }, playback2);
    if (c2.ws?.readyState === 1) rec.reconnectCloseAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
    rec.reconnectCloseInfo = c2.closeInfo;
    if (playback2) { playback2.stop(); playback2 = null; }
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 5).join(' | ') };
    log('H4 ERROR', e.message);
    for (const cc of [c2, c1]) {
      try { if (!cc) continue; if (cc.ws && cc.ws.readyState === 1) await closeSession(cc, { timeoutMs: 3000 }); else cc.terminate?.(); } catch {}
    }
  } finally {
    try { playback1?.stop(); playback2?.stop(); } catch {}
    rec.originalCloseInfo = rec.originalCloseInfo ?? c1?.closeInfo ?? null;
    rec.reconnectCloseInfo = rec.reconnectCloseInfo ?? c2?.closeInfo ?? null;
    rec.timelineOld = nonBinaryTimeline(c1);
    rec.timelineNew = nonBinaryTimeline(c2);
    rec.binarySummary = { original: binarySummary(c1), reconnect: binarySummary(c2) };
    rec.endedAt = nowIso();
    out.artifact = saveArtifact(ARTIFACT, out);
    log('H4 saved ->', out.artifact);
  }
  await sleep(900);
  return rec;
}

// ---------------------------------------------------------------------------
// compact machine-readable summary (printed + saved)
// ---------------------------------------------------------------------------
function buildSummary() {
  const s = { cases: {}, h5: { offline5: 'H1（同一流程）', offline30: 'H5_30', offline90: WITH_90S ? 'H5_90' : '未运行（--with-90s 可启用）' } };
  for (const [label, rec] of Object.entries(out.cases)) {
    const c = s.cases[label] = { blocked: !!rec.blocked, error: rec.error?.message ?? null };
    if (rec.blocked) { c.blockedReason = rec.blocked.reason; continue; }
    c.originalSessionId = rec.originalSessionId ?? null;
    c.delegationId = rec.delegationId ?? null;
    c.delegationObjective = rec.delegationObjective ?? null;
    c.originalClosed = rec.originalCloseAck?.frame?.action === 'session.closed';
    c.originalSessionClosedId = rec.originalCloseAck?.frame?.data?.session_id ?? null;
    c.originalUsage = rec.originalCloseAck?.frame?.data?.usage ?? null;
    c.originalWsClose = rec.originalCloseInfo ? { code: rec.originalCloseInfo.code, reason: rec.originalCloseInfo.reason } : null;
    c.offline = rec.offline ?? null;
    c.returnedSessionId = rec.reconnect?.returnedSessionId ?? null;
    c.sameSession = rec.reconnect?.sameSession ?? null;
    c.followupActions = rec.reconnectFollowupActions ?? null;
    c.reconnectWsClose = rec.reconnectCloseInfo ? { code: rec.reconnectCloseInfo.code, reason: rec.reconnectCloseInfo.reason } : null;
    c.reconnectUsage = rec.reconnectCloseAck?.frame?.data?.usage ?? null;
    const p = rec.afterReconnect ?? {};
    if (label === 'H2') {
      c.preCloseE1 = briefResult(rec.preClose?.E1);
      c.preCloseU1 = { sent: !!rec.preClose?.U1, ackedBeforeClose: rec.preClose?.U1?.ackedBeforeClose ?? null, errorBeforeClose: rec.preClose?.U1?.errorBeforeClose?.data ?? null };
      c.replayE1 = briefResult(p.replayE1);
      c.replayU1 = briefResult(p.replayU1);
      c.newEventAfterReplays = briefResult(p.newEvent);
    } else if (label === 'H3' || label === 'H4') {
      c.preCloseFinal = label === 'H3'
        ? { ack: rec.preClose?.F?.result ?? null, ackLatencyMs: rec.preClose?.F?.ackLatencyMs ?? null, ackData: rec.preClose?.F?.ack?.data ?? null, error: rec.preClose?.F?.error?.data ?? null, responseCreated: rec.preClose?.F?.responseCreated ?? null }
        : { ackedBeforeClose: rec.preClose?.F?.ackedBeforeClose ?? null, ackBeforeClose: rec.preClose?.F?.ackBeforeClose ?? null, errorBeforeClose: rec.preClose?.F?.errorBeforeClose ?? null, responseCreatedBeforeClose: rec.preClose?.F?.responseCreatedBeforeClose ?? null };
      c.replayFinal = briefResult(p.replayFinal);
      c.replayFinalResponseCounts = p.replayFinalResponse?.counts ?? null;
      c.replayFinalRunIds = p.replayFinalResponse?.uniqueRunIds ?? null;
      c.newCommentaryAfterReplay = briefResult(p.newCommentaryInProgress);
      c.newCommentaryResponseCounts = p.newCommentaryResponse?.counts ?? null;
    } else {
      c.newThinking = briefResult(p.newThinking);
      c.newFinal = briefResult(p.newFinal);
      c.newFinalResponseCounts = p.newFinalResponse?.counts ?? null;
      c.newFinalUniqueRunIds = p.newFinalResponse?.uniqueRunIds ?? null;
      c.newFinalTranscripts = p.newFinalResponse?.perRun?.map((r) => r.transcriptText) ?? null;
    }
  }
  return s;
}

// ---------------------------------------------------------------------------
// run cases serially
// ---------------------------------------------------------------------------
const plan = [];
if (selected('H1')) plan.push(() => hangupNewEventsCase('H1', { offlineSec: 5, note: '核心：优雅 session.close 后离线 5s，用原 S attach；若同 id 先发新 event_id thinking in_progress，再发新 event_id commentary completed final' }));
if (selected('H2')) plan.push(() => h2OldEventReplay());
if (selected('H3')) plan.push(() => h3ConfirmedFinalReplay());
if (selected('H4')) plan.push(() => h4UnconfirmedFinalReplay());
if (selected('H5_30')) plan.push(() => hangupNewEventsCase('H5_30', { offlineSec: 30, note: 'H5 时长变体：优雅 close 后离线 30s 再以原 S attach，流程同 H1' }));
if (WITH_90S && selected('H5_90')) plan.push(() => hangupNewEventsCase('H5_90', { offlineSec: 90, note: 'H5 时长变体：优雅 close 后离线 90s 再以原 S attach，流程同 H1' }));

log('P12 plan:', plan.length, 'case(s); with90s=', WITH_90S);
for (const run of plan) { try { await run(); } catch (e) { log('case runner threw:', e.message); } }

out.endedAt = nowIso();
out.summary = buildSummary();
out.artifact = saveArtifact(ARTIFACT, out);
log('P12 done. summary:', JSON.stringify(out.summary, null, 2));
log('saved', out.artifact);
process.exit(0);
