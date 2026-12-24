// P12b — spoken commentary overlap after a real client delegation (raw WS, single connection, real service).
//
// Subcases (same session + same delegation D, run serially with quiet windows in between):
//   d  control: session.thinking.append in_progress (new event_id) must NOT trigger any response.created.
//   a  two consecutive spoken commentary in_progress frames (~70ms apart, different event_id):
//      how many response.created / response.audio.started / audio.done|response.ended, which run_ids, which transcripts?
//   b  two spoken commentary in_progress frames ~3s apart and after the first one finished playing:
//      expect two independent spoken responses.
//   c  spoken commentary in_progress, then 500ms later commentary completed final:
//      merged into one spoken response, or two?
//
// "Spoken progress" is the SDK's wire shape for reportProgress(text,{spoken:true}): action=session.commentary.append,
// status=in_progress (there is no extra `spoken` field on the wire; see node_modules/@mossai/mosslive/sdk/index.mjs).
//
// Flags: --skip-a / --skip-b / --skip-c / --skip-d (optional, for partial reruns); default runs d,a,b,c.
// SECURITY: key only read from repo-root .env at runtime; artifacts saved via saveArtifact()/redact().
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16,
  saveArtifact, nowIso, SDK_VERSION, getConfig, OUT_DIR, PROBE_USER,
} from './lib.mjs';

const cfg = getConfig();
const ARTIFACT = 'p12b-spoken-overlap';
const CONNECT_DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const INSTRUCTIONS = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';
const INSTRUCTIONS_RETRY = '你是语音助手。只要用户说“派发一个后台任务”，你必须立刻创建一个 client delegation 后台任务，不要自己写诗、不要自己回答、不要提问或解释。';
const INSTRUCTIONS_RETRY2 = '这是强制要求：用户只要提到“后台任务”，你必须先调用客户端委派（client delegation）创建后台任务，绝对不要自己完成计算、写诗或数数，也不要先提问。';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const audioDir = join(OUT_DIR, 'audio');
const args = process.argv.slice(2);
const SKIP = new Set(args.filter((a) => a.startsWith('--skip-')).map((a) => a.slice('--skip-'.length)));

const out = {
  probe: 'P12b',
  title: 'spoken commentary 双播报：短间隔并发、播完后间隔、in_progress + 500ms final 叠加，以及 thinking 不触发播报',
  sdkVersion: SDK_VERSION,
  startedAt: nowIso(),
  environment: { node: process.version, platform: process.platform, modelRequested: cfg.model, url: cfg.url, user: PROBE_USER, args },
  instructions: { first: INSTRUCTIONS, retry: INSTRUCTIONS_RETRY, retry2: INSTRUCTIONS_RETRY2 },
  subcases: {},
  sentFrames: [],
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function projectEvents(c, sinceIdx = 0) {
  return c.events.slice(sinceIdx)
    .filter((e) => e.frame?.action !== 'response.audio.context')
    .map((e) => ({ ms: e.ms, t: e.t, action: e.frame?.action ?? e.frame?.type ?? null, data: e.frame?.data ?? null }));
}
function nonBinaryTimeline(c) {
  return c ? c.timeline.filter((e) => e.kind !== 'binary') : [];
}

function runSummary(c, { sinceIdx = 0, sinceMs = 0 } = {}, playback = null) {
  const evs = c.events.slice(sinceIdx);
  const by = (action) => evs.filter((e) => e.frame?.action === action);
  const created = by('response.created').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null, kind: e.frame.data?.kind ?? null }));
  const audioStarted = by('response.audio.started').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null }));
  const audioDone = by('response.audio.done').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null }));
  const responseEnded = by('response.ended').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, turn_id: e.frame.data?.turn_id ?? null, status: e.frame.data?.status ?? null, item_id: e.frame.data?.item_id ?? null }));
  const interrupted = by('response.interrupted').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, data: e.frame.data ?? null }));
  const audioStop = by('response.audio.stop').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, data: e.frame.data ?? null }));
  const transcriptDone = by('output.transcript.done').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, text: e.frame.data?.text ?? null }));
  const transcriptUpdated = by('output.transcript.updated').map((e) => ({ ms: e.ms, t: e.t, run_id: e.frame.data?.run_id ?? null, text: e.frame.data?.text ?? null }));
  const contexts = playback ? playback.contexts.filter((x) => x.ms >= sinceMs) : [];
  const audio = playback ? playback.audio.filter((x) => x.ms >= sinceMs) : [];
  const allRunIds = [...new Set(
    [...created, ...audioStarted, ...audioDone, ...responseEnded, ...interrupted, ...audioStop, ...transcriptDone]
      .map((x) => x.run_id).filter(Boolean),
  )];
  const perRun = allRunIds.map((runId) => {
    const mine = (arr) => arr.filter((x) => x.run_id === runId);
    const bins = audio.filter((x) => x.ctx?.run_id === runId);
    return {
      run_id: runId,
      counts: {
        created: mine(created).length, audioStarted: mine(audioStarted).length, audioDone: mine(audioDone).length,
        responseEnded: mine(responseEnded).length, interrupted: mine(interrupted).length, transcriptDone: mine(transcriptDone).length,
      },
      createdAt: mine(created), audioStartedAt: mine(audioStarted), audioDoneAt: mine(audioDone), responseEndedAt: mine(responseEnded),
      interruptedAt: mine(interrupted), transcriptDone: mine(transcriptDone),
      transcriptText: mine(transcriptDone).map((x) => x.text).filter((x) => typeof x === 'string').join(' '),
      audioChunks: bins.length, audioBytes: bins.reduce((a, b) => a + (b.size ?? 0), 0),
      firstBinaryAtMs: bins[0]?.ms ?? null, lastBinaryAtMs: bins[bins.length - 1]?.ms ?? null,
      audioContexts: contexts.filter((x) => x.run_id === runId).length,
    };
  });
  return {
    sinceIdx, sinceMs,
    counts: {
      responseCreated: created.length, audioStarted: audioStarted.length, audioDone: audioDone.length,
      responseEnded: responseEnded.length, interrupted: interrupted.length, audioStop: audioStop.length,
      outputTranscriptDone: transcriptDone.length,
      audioContexts: evs.filter((e) => e.frame?.action === 'response.audio.context').length,
      inboundBinaryChunks: c.binary.filter((b) => b.ms >= sinceMs).length,
      errors: by('error').length,
    },
    createdByRun: created.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    audioStartedByRun: audioStarted.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    audioDoneByRun: audioDone.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    responseEndedByRun: responseEnded.reduce((acc, x) => { const k = x.run_id ?? 'null'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
    uniqueRunIds: allRunIds,
    created, audioStarted, audioDone, responseEnded, interrupted, audioStop, transcriptDone, transcriptUpdated, perRun,
  };
}

function sendFrame(c, frame, note) {
  const entry = c.sendJson(frame, note);
  out.sentFrames.push({ ms: entry.ms, t: entry.t, note, action: frame.action, event_id: frame.event_id, delegation_id: frame.delegation_id, status: frame.status ?? null, content: frame.content ?? null });
  return { ms: entry.ms, t: entry.t };
}

async function waitForAck(c, sinceIdx, eventId, expectAction, timeoutMs = 5000) {
  const start = c.elapsed();
  while (c.elapsed() - start < timeoutMs) {
    const evs = c.events.slice(sinceIdx);
    const ack = evs.find((e) => e.frame?.action === expectAction && e.frame.data?.client_event_id === eventId);
    if (ack) return { ack: { ms: ack.ms, t: ack.t, action: ack.frame.action, data: ack.frame.data }, waitedMs: c.elapsed() - start };
    const err = evs.find((e) => e.frame?.action === 'error' && (e.frame.data?.error?.client_event_id === eventId || e.frame.data?.error?.client_event_id == null));
    if (err) return { error: { ms: err.ms, t: err.t, action: 'error', data: err.frame.data }, waitedMs: c.elapsed() - start };
    if (c.closeInfo) break;
    await sleep(25);
  }
  return { timeout: true, waitedMs: c.elapsed() - start };
}

async function waitForActionFrom(c, sinceIdx, actions, timeoutMs = 7000, { exceptRunId = null } = {}) {
  const wanted = Array.isArray(actions) ? actions : [actions];
  const start = c.elapsed();
  while (c.elapsed() - start < timeoutMs) {
    const ev = c.events.slice(sinceIdx).find((e) => wanted.includes(e.frame?.action) && (exceptRunId === null || e.frame?.data?.run_id !== exceptRunId));
    if (ev) return { event: { ms: ev.ms, t: ev.t, action: ev.frame.action, data: ev.frame.data ?? null }, waitedMs: c.elapsed() - start };
    if (c.closeInfo) break;
    await sleep(40);
  }
  return { event: null, waitedMs: c.elapsed() - start };
}

async function waitQuiet(c, { quietMs = 2200, maxMs = 18000 } = {}) {
  const start = c.elapsed();
  let lastCount = c.events.length;
  let lastChangeMs = c.elapsed();
  while (c.elapsed() - start < maxMs) {
    await sleep(100);
    if (c.events.length !== lastCount) { lastCount = c.events.length; lastChangeMs = c.elapsed(); }
    if (c.closeInfo) break;
    if (c.elapsed() - lastChangeMs >= quietMs) break;
  }
  return { waitedMs: c.elapsed() - start, quietForMs: c.elapsed() - lastChangeMs, isQuiet: c.elapsed() - lastChangeMs >= quietMs };
}

function acksFor(c, sinceIdx, sentList) {
  const evs = c.events.slice(sinceIdx);
  return sentList.map(({ frame, sent, expectAction }) => {
    const ack = evs.find((e) => e.frame?.action === expectAction && e.frame.data?.client_event_id === frame.event_id);
    const err = evs.find((e) => e.frame?.action === 'error' && (e.frame.data?.error?.client_event_id === frame.event_id || e.frame.data?.error?.client_event_id == null));
    return {
      event_id: frame.event_id, action: frame.action, status: frame.status ?? null, content: frame.content ?? null,
      sentMs: sent.ms, sentAt: sent.t,
      result: err ? 'error' : ack ? 'acked' : 'no_ack',
      ack: ack ? { ms: ack.ms, t: ack.t, action: ack.frame.action, data: ack.frame.data ?? null } : null,
      error: err ? { ms: err.ms, t: err.t, data: err.frame.data ?? null } : null,
      ackLatencyMs: ack ? ack.ms - sent.ms : null,
    };
  });
}

// ---------------------------------------------------------------------------
// trigger real delegation (same two-attempt wording strategy as P12)
// ---------------------------------------------------------------------------
async function triggerDelegation(c) {
  const tries = [
    { file: 'p7_task.wav', instructions: INSTRUCTIONS, note: 'first wording: p7_task.wav' },
    { file: 'p5_task.wav', instructions: INSTRUCTIONS_RETRY, note: 'retry 1: stronger instruction + p5_task.wav' },
    { file: 'p6_cancel.wav', instructions: INSTRUCTIONS_RETRY2, note: 'retry 2: forceful instruction + p6_cancel.wav' },
  ];
  out.delegationTrigger = [];
  for (let i = 0; i < tries.length; i++) {
    const t = tries[i];
    if (i > 0) {
      // Let whatever the model said instead of delegating finish before re-instruction + next utterance.
      const preQuiet = await waitQuiet(c, { quietMs: 1300, maxMs: 9000 });
      c.sendJson({ action: 'session.update', session: { instructions: t.instructions } });
      const upd = await c.waitFor((f) => f?.action === 'session.updated' || f?.action === 'error', 6000, { label: 'session.updated(retry)' }).catch((e) => ({ error: e.message }));
      await sleep(300);
      out.delegationTrigger.push({ attempt: i, note: 'retry instruction sent', preQuiet, sessionUpdated: upd.frame ?? upd });
    }
    const snapIdx = c.events.length; const streamStartMs = c.elapsed();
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
    out.delegationTrigger.push({ attempt: i, file: t.file, note: t.note, streamStartMs, streamEndMs, framesSent: st.framesSent, streamMs: st.ms, receivedDelegationCreated: !!created, created: created ? { ms: created.ms, t: created.t, frame: created.frame } : null });
    if (created) {
      out.delegationCreated = { ms: created.ms, t: created.t, frame: created.frame };
      out.delegationId = created.frame.data?.delegation?.id ?? null;
      out.delegationObjective = created.frame.data?.objective ?? null;
      log('delegation.created id=', out.delegationId, 'objective=', JSON.stringify(out.delegationObjective));
      return created;
    }
    log('no delegation.created in attempt', i, '(', t.file, ')');
    await sleep(500);
  }
  return null;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
const c = new ProbeClient('P12b-spoken-overlap');
let playback = null;
try {
  const attempts = [];
  out.connectAttempts = attempts;
  await connectWithRetry(c, {}, { delays: CONNECT_DELAYS, log: (x) => { attempts.push(x); log('connect', JSON.stringify(x)); } });
  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attach = a;
  if (a.frame?.action !== 'session_attached') throw new Error(`attach failed: ${JSON.stringify(a).slice(0, 300)}`);
  out.originalSessionId = a.frame.data.session_id;
  c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  c.sendJson({ action: 'session.update', session: { instructions: INSTRUCTIONS } });
  const upd = await c.waitFor((f) => f?.action === 'session.updated' || f?.action === 'error', 6000, { label: 'session.updated' }).catch((e) => ({ error: e.message }));
  out.sessionUpdated = upd.frame ?? upd;
  playback = autoAckPlayback(c);
  c.sendJson({ action: 'mic_state', enabled: true });
  await sleep(250);

  const created = await triggerDelegation(c);
  if (!created) {
    out.blocked = { reason: 'no_delegation_created_after_retry', message: '模型多次语音请求（p7_task/p5_task/p6_cancel + 加强指令）后均未产生 session.delegation.created；未伪造后续用例' };
    out.closeAck = await closeSession(c, { timeoutMs: 5000 });
    out.closeInfo = c.closeInfo;
    playback.stop(); playback = null;
    throw Object.assign(new Error('BLOCKED_NO_DELEGATION'), { blockedOnly: true });
  }
  const D = out.delegationId;

  // Let any speech that belongs to the initial turn settle, so subcase windows only contain our appends.
  const baselineQuiet = await waitQuiet(c, { quietMs: 2500, maxMs: 22000 });
  const baseline = runSummary(c, { sinceIdx: 0, sinceMs: 0 }, playback);
  out.baseline = { atMs: c.elapsed(), baselineQuiet, counts: baseline.counts, uniqueRunIds: baseline.uniqueRunIds, perRun: baseline.perRun.map((r) => ({ run_id: r.run_id, transcriptText: r.transcriptText, counts: r.counts })) };
  log('baseline quiet=', JSON.stringify(baselineQuiet), 'runs so far=', baseline.uniqueRunIds.length);

  // ---------------- (d) thinking in_progress control: must not trigger any response.created ----------------
  if (!SKIP.has('d')) {
    const sc = out.subcases.d_thinking_no_speech = { id: 'd_thinking_no_speech', note: 'thinking in_progress（新 event_id）不应触发任何 response.created / 播报', startedAt: nowIso() };
    const snapIdx = c.events.length; const snapMs = c.elapsed();
    const frame = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D, content: '进度：仅记录思考进度，不请求语音播报。', status: 'in_progress' };
    const sent = sendFrame(c, frame, 'P12b:d:thinking-in-progress');
    const ackWait = await waitForAck(c, snapIdx, frame.event_id, 'session.thinking.appended', 5000);
    sc.ackWait = ackWait;
    log('(d) thinking ack:', ackWait.ack ? `ack(+${ackWait.ack.ms - sent.ms}ms)` : JSON.stringify(ackWait));
    const createdWatch = await waitForActionFrom(c, snapIdx, 'response.created', 3200);
    sc.responseCreatedWatch = { waitedMs: createdWatch.waitedMs, gotCreated: !!createdWatch.event, event: createdWatch.event };
    await waitQuiet(c, { quietMs: 1800, maxMs: 9000 });
    sc.sent = [{ frame, sent }];
    sc.acks = acksFor(c, snapIdx, [{ frame, sent, expectAction: 'session.thinking.appended' }]);
    sc.runSummary = runSummary(c, { sinceIdx: snapIdx, sinceMs: snapMs }, playback);
    sc.thinkingTriggeredSpeech = sc.runSummary.counts.responseCreated > 0 || sc.runSummary.counts.audioStarted > 0 || sc.runSummary.counts.inboundBinaryChunks > 0;
    sc.windowMs = c.elapsed() - snapMs;
    sc.endedAt = nowIso();
    sc.verdict = sc.thinkingTriggeredSpeech ? 'UNEXPECTED: thinking in_progress was accompanied by speech output' : 'no response.created / no audio for thinking in_progress in the observation window';
    log('(d) result: created=', sc.runSummary.counts.responseCreated, 'audioStarted=', sc.runSummary.counts.audioStarted, 'binaryChunks=', sc.runSummary.counts.inboundBinaryChunks, '->', sc.verdict);
    out.artifact = saveArtifact(ARTIFACT, out);
  }

  // ---------------- (a) two spoken commentary in_progress ~70ms apart ----------------
  if (!SKIP.has('a')) {
    await waitQuiet(c, { quietMs: 1200, maxMs: 8000 });
    const sc = out.subcases.a_two_spoken_fast = { id: 'a_two_spoken_fast', note: '连续两条 spoken commentary in_progress，间隔约 70ms，不同 event_id', startedAt: nowIso() };
    const snapIdx = c.events.length; const snapMs = c.elapsed();
    const f1 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '播报甲：苹果已经洗干净了，请稍等。', status: 'in_progress' };
    const f2 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '播报乙：香蕉也切好了，马上就好。', status: 'in_progress' };
    const s1 = sendFrame(c, f1, 'P12b:a:spoken-1');
    await sleep(70);
    const s2 = sendFrame(c, f2, 'P12b:a:spoken-2');
    sc.sent = [{ frame: f1, sent: s1 }, { frame: f2, sent: s2 }];
    sc.sendGapMs = s2.ms - s1.ms;
    log('(a) sent two spoken commentary, gap=', sc.sendGapMs, 'ms');
    const firstCreated = await waitForActionFrom(c, snapIdx, 'response.created', 6500);
    sc.firstResponseCreated = firstCreated;
    const quiet = await waitQuiet(c, { quietMs: 2600, maxMs: 28000 });
    sc.quiet = quiet;
    sc.acks = acksFor(c, snapIdx, [{ frame: f1, sent: s1, expectAction: 'session.commentary.appended' }, { frame: f2, sent: s2, expectAction: 'session.commentary.appended' }]);
    sc.runSummary = runSummary(c, { sinceIdx: snapIdx, sinceMs: snapMs }, playback);
    sc.windowMs = c.elapsed() - snapMs;
    const runsWithCreated = sc.runSummary.perRun.filter((r) => r.counts.created > 0).length;
    sc.verdict = `response.created x${sc.runSummary.counts.responseCreated}, distinct run_ids=${sc.runSummary.uniqueRunIds.length}, runsWithCreated=${runsWithCreated}, audio.started x${sc.runSummary.counts.audioStarted}, audio.done x${sc.runSummary.counts.audioDone}, response.ended x${sc.runSummary.counts.responseEnded}, interrupted x${sc.runSummary.counts.interrupted}`;
    sc.endedAt = nowIso();
    log('(a) result:', sc.verdict);
    for (const r of sc.runSummary.perRun) log('(a) run', r.run_id, 'chunks=', r.audioChunks, 'bytes=', r.audioBytes, 'transcript=', JSON.stringify(r.transcriptText));
    out.artifact = saveArtifact(ARTIFACT, out);
  }

  // ---------------- (b) two spoken commentary ~3s apart, first fully played before second ----------------
  if (!SKIP.has('b')) {
    await waitQuiet(c, { quietMs: 1500, maxMs: 8000 });
    const sc = out.subcases.b_two_spoken_spaced = { id: 'b_two_spoken_spaced', note: '两条 spoken commentary in_progress 间隔约 3s（等前条 response.ended/audio.done 后再发第二条）', startedAt: nowIso() };
    const snapIdx = c.events.length; const snapMs = c.elapsed();
    const f1 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '播报丙：橙子正在装箱，稍后送到。', status: 'in_progress' };
    const f2 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '播报丁：葡萄已经包装完毕，正在发货。', status: 'in_progress' };
    const s1 = sendFrame(c, f1, 'P12b:b:spoken-1');
    sc.sent = [{ frame: f1, sent: s1 }];
    log('(b) sent spoken #1 at', s1.ms, 'ms; waiting for its response to finish…');
    const created1 = await waitForActionFrom(c, snapIdx, 'response.created', 7000);
    sc.firstResponseCreated = created1;
    const firstRunId = created1.event?.data?.run_id ?? null;
    const end1 = await waitForActionFrom(c, snapIdx, ['response.ended', 'response.audio.done'], 16000);
    sc.firstRunEnd = end1;
    await sleep(250);
    const elapsedSinceS1 = c.elapsed() - s1.ms;
    if (elapsedSinceS1 < 3000) await sleep(3000 - elapsedSinceS1);
    const s2 = sendFrame(c, f2, 'P12b:b:spoken-2');
    sc.sent.push({ frame: f2, sent: s2 });
    sc.sendGapMs = s2.ms - s1.ms;
    sc.firstRunEndedBeforeSecondSent = end1.event ? end1.event.ms <= s2.ms : null;
    sc.secondSentAtMs = s2.ms;
    log('(b) sent spoken #2 at', s2.ms, 'ms; gap=', sc.sendGapMs, 'ms; firstEndBeforeSecond=', sc.firstRunEndedBeforeSecondSent);
    const created2 = await waitForActionFrom(c, snapIdx, 'response.created', 7500, { exceptRunId: firstRunId });
    sc.secondDistinctResponseCreated = created2;
    const quiet = await waitQuiet(c, { quietMs: 2600, maxMs: 28000 });
    sc.quiet = quiet;
    sc.acks = acksFor(c, snapIdx, [{ frame: f1, sent: s1, expectAction: 'session.commentary.appended' }, { frame: f2, sent: s2, expectAction: 'session.commentary.appended' }]);
    sc.runSummary = runSummary(c, { sinceIdx: snapIdx, sinceMs: snapMs }, playback);
    sc.windowMs = c.elapsed() - snapMs;
    sc.verdict = `response.created x${sc.runSummary.counts.responseCreated}, distinct run_ids=${sc.runSummary.uniqueRunIds.length}, audio.started x${sc.runSummary.counts.audioStarted}, audio.done x${sc.runSummary.counts.audioDone}, response.ended x${sc.runSummary.counts.responseEnded}; gap=${sc.sendGapMs}ms`;
    sc.endedAt = nowIso();
    log('(b) result:', sc.verdict);
    for (const r of sc.runSummary.perRun) log('(b) run', r.run_id, 'chunks=', r.audioChunks, 'bytes=', r.audioBytes, 'transcript=', JSON.stringify(r.transcriptText));
    out.artifact = saveArtifact(ARTIFACT, out);
  }

  // ---------------- (c) spoken in_progress then 500ms later commentary completed final ----------------
  if (!SKIP.has('c')) {
    await waitQuiet(c, { quietMs: 1800, maxMs: 8000 });
    const sc = out.subcases.c_spoken_then_final_500ms = { id: 'c_spoken_then_final_500ms', note: 'spoken commentary in_progress 后 500ms 发 commentary completed final → 合并一次还是两次播报', startedAt: nowIso() };
    const snapIdx = c.events.length; const snapMs = c.elapsed();
    const f1 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '播报戊：正在整理今天的最终答复，请稍候。', status: 'in_progress' };
    const fF = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D, content: '最终结果：整理完毕，今天的建议是喝一杯温热的柚子茶。', status: 'completed' };
    const s1 = sendFrame(c, f1, 'P12b:c:spoken-in-progress');
    await sleep(500);
    const sF = sendFrame(c, fF, 'P12b:c:final-completed');
    sc.sent = [{ frame: f1, sent: s1 }, { frame: fF, sent: sF }];
    sc.sendGapMs = sF.ms - s1.ms;
    log('(c) sent spoken in_progress then final, gap=', sc.sendGapMs, 'ms');
    const firstCreated = await waitForActionFrom(c, snapIdx, 'response.created', 7000);
    sc.firstResponseCreated = firstCreated;
    const quiet = await waitQuiet(c, { quietMs: 3000, maxMs: 32000 });
    sc.quiet = quiet;
    sc.acks = acksFor(c, snapIdx, [{ frame: f1, sent: s1, expectAction: 'session.commentary.appended' }, { frame: fF, sent: sF, expectAction: 'session.commentary.appended' }]);
    sc.runSummary = runSummary(c, { sinceIdx: snapIdx, sinceMs: snapMs }, playback);
    sc.windowMs = c.elapsed() - snapMs;
    sc.createdBeforeFinalSent = sc.runSummary.created.filter((x) => x.ms < sF.ms);
    sc.createdAtOrAfterFinalSent = sc.runSummary.created.filter((x) => x.ms >= sF.ms);
    sc.runsWithCreated = sc.runSummary.perRun.filter((r) => r.counts.created > 0).length;
    sc.distinctRunIds = sc.runSummary.uniqueRunIds.length;
    if (sc.runSummary.counts.responseCreated === 0) sc.verdict = 'no response.created observed after either append';
    else if (sc.runSummary.counts.responseCreated === 1 && sc.runSummary.counts.audioStarted <= 1) sc.verdict = 'one spoken response created (single run; final merged into / did not start a second response)';
    else if (sc.runSummary.counts.responseCreated >= 2 || sc.distinctRunIds >= 2) sc.verdict = `two separate spoken responses (response.created x${sc.runSummary.counts.responseCreated}, distinct run_ids=${sc.distinctRunIds})`;
    else sc.verdict = `one response.created, distinct run_ids=${sc.distinctRunIds}, audio.started x${sc.runSummary.counts.audioStarted}`;
    sc.endedAt = nowIso();
    log('(c) result:', sc.verdict);
    for (const r of sc.runSummary.perRun) log('(c) run', r.run_id, 'chunks=', r.audioChunks, 'bytes=', r.audioBytes, 'transcript=', JSON.stringify(r.transcriptText));
    out.artifact = saveArtifact(ARTIFACT, out);
  }

  out.finalFrames = projectEvents(c, 0);
  out.closeAck = await closeSession(c, { timeoutMs: 5000 });
  out.closeInfo = c.closeInfo;
  playback.stop(); playback = null;
  log('closed: usage=', JSON.stringify(out.closeAck?.frame?.data?.usage ?? null), 'ws=', JSON.stringify(out.closeInfo));
} catch (e) {
  if (!e.blockedOnly) out.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 5).join(' | ') };
  log('P12b ERROR', e.message);
  try {
    if (c.ws && c.ws.readyState === 1) { out.closeAck = out.closeAck ?? await closeSession(c, { timeoutMs: 4000 }); out.closeInfo = out.closeInfo ?? c.closeInfo; }
    else c.terminate();
  } catch {}
  try { playback?.stop(); } catch {}
} finally {
  out.timeline = nonBinaryTimeline(c);
  out.binarySummary = { inboundFrames: c.binary.length, inboundBytes: c.binary.reduce((a, b) => a + b.size, 0) };
  out.endedAt = nowIso();
  // compact summary for console + artifact
  out.summary = {};
  for (const [k, sc] of Object.entries(out.subcases)) {
    out.summary[k] = { verdict: sc.verdict ?? null, counts: sc.runSummary?.counts ?? null, uniqueRunIds: sc.runSummary?.uniqueRunIds ?? null, transcripts: sc.runSummary?.perRun?.map((r) => r.transcriptText) ?? null, acks: (sc.acks ?? []).map((x) => ({ event_id: x.event_id, status: x.status, result: x.result, ackLatencyMs: x.ackLatencyMs })), sendGapMs: sc.sendGapMs ?? null };
  }
  out.artifact = saveArtifact(ARTIFACT, out);
  log('P12b summary:', JSON.stringify(out.summary, null, 2));
  log('saved', out.artifact);
  process.exit(0);
}
