// P7 — reconnect: abrupt WS drop then re-attach with the original session_id immediately / +10s / +30s / +60s.
// Also: unknown session_id behaviour, whether an old delegation survives, duplicate event_id append after reconnect,
// and whether session-level instructions survive the reattach. Long-running (~3-4 min).
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P7', title: '重连、恢复窗口、SESSION_CHANGED、旧 delegation 与重复 event_id', sdkVersion: SDK_VERSION, startedAt: nowIso(), cases: {} };
const CONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 20000, 30000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const instructions = '你的秘密代号是青松。当用户问你的代号是什么时，只回答“青松”。其他时候用简短中文回应。';
const audioDir = join(OUT_DIR, 'audio');

async function connectFromDisconnect(c, t0, attempts) {
  const delaysAfter = [1000, 2000, 4000, 8000, 15000, 20000, 30000];
  for (let i = 0; ; i++) {
    const at = Date.now() - t0;
    try { await c.connect({ handshakeTimeoutMs: 10000 }); attempts.push({ attempt: i, atMsAfterDisconnect: at, ok: true }); return true; }
    catch (e) {
      attempts.push({ attempt: i, atMsAfterDisconnect: at, ok: false, httpStatus: e.httpStatus ?? null, message: e.message });
      if (e.httpStatus !== 429 || i >= delaysAfter.length) return false;
      await sleep(delaysAfter[i]);
    }
  }
}

/** Send an append frame and wait for its ack / an error frame. */
async function appendAndWait(c, frame, expectAckAction, timeoutMs = 6000) {
  const received = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    received.push({ ms: item.ms, t: item.t, frame: redact(item.frame, cfg.apiKey) });
  });
  const sentMs = c.elapsed(); const sentAt = nowIso();
  c.sendJson(frame);
  while (c.elapsed() - sentMs < timeoutMs && !closed) {
    if (received.some((r) => r.frame.action === 'error' || r.frame.action === expectAckAction)) break;
    await sleep(30);
  }
  off();
  const ackFrame = received.find((r) => r.frame.action === expectAckAction) ?? null;
  const errFrame = received.find((r) => r.frame.action === 'error') ?? null;
  return {
    sentAt, sentMs, elapsedMs: c.elapsed() - sentMs,
    result: errFrame ? 'error' : ackFrame ? 'acked' : closed ? 'closed' : 'timeout',
    ackFrame: ackFrame?.frame ?? null, errorFrame: errFrame?.frame ?? null, received, closed: closed ?? undefined,
    ackClientEventIdMatches: ackFrame ? ackFrame.frame.data?.client_event_id === frame.event_id : null,
  };
}
const evSummary = (c) => c.events.map((e) => ({ ms: e.ms, t: e.t, action: e.frame.action ?? e.frame.type ?? null, data: redact(e.frame.data ?? null, cfg.apiKey) })).filter((e) => e.action !== 'response.audio.context');

// ---------- Case 0: unknown / random session_id ----------
{
  const rec = out.cases.unknownSessionId = { note: '用随机 UUID 作为 session_id 带原 user attach，观察 SESSION_CHANGED / 报错 / 新 session', startedAt: nowIso() };
  const c = new ProbeClient('P7-unknown');
  try {
    await connectWithRetry(c, {}, { delays: CONNECT_DELAYS, log: (x) => log('unknown connect', JSON.stringify(x)) });
    rec.requestedSessionId = randomUUID();
    const a = await attach(c, { session_id: rec.requestedSessionId, memory_scope: 'user', delegation: { type: 'client' } }, 12000);
    rec.attachResult = redact(a, cfg.apiKey);
    if (a.frame?.action === 'session_attached') {
      rec.returnedSessionId = a.frame.data?.session_id;
      rec.sessionIdEqualsRequested = rec.returnedSessionId === rec.requestedSessionId;
      rec.sdkWouldThrowSessionChanged = rec.returnedSessionId !== rec.requestedSessionId;
    }
    await sleep(1000);
    rec.followupFrames = evSummary(c);
    if (c.ws?.readyState === 1) rec.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
    rec.closeInfo = c.closeInfo;
    log('unknown session result:', JSON.stringify(rec.attachResult?.frame ?? rec.attachResult).slice(0, 400));
  } catch (e) { rec.error = { message: e.message, httpStatus: e.httpStatus ?? null }; c.terminate(); log('unknown ERROR', e.message); }
  rec.timeline = c.timeline; rec.endedAt = nowIso();
  await sleep(800);
}

// ---------- Case 1: immediate reconnect + old delegation + duplicate event_id + instruction persistence ----------
{
  const rec = out.cases.immediateReconnect = { note: 'Abrupt terminate 后立即用原 sessionId 重连；重连后复用旧 delegation_id / 旧 event_id；并检查旧 instructions 是否保留', startedAt: nowIso() };
  const c1 = new ProbeClient('P7-immediate-old');
  let c2 = null;
  try {
    await connectWithRetry(c1, {}, { delays: CONNECT_DELAYS, log: (x) => log('immediate c1 connect', JSON.stringify(x)) });
    const a1 = await attach(c1, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.originalAttach = redact(a1.frame ?? a1, cfg.apiKey);
    if (a1.frame?.action !== 'session_attached') throw new Error('initial attach failed');
    const S1 = a1.frame.data.session_id; rec.originalSessionId = S1;
    log('original session:', S1);
    c1.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    await sleep(200);
    c1.sendJson({ action: 'session.update', session: { instructions } });
    rec.sessionUpdated = redact(await c1.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
    const ack1 = autoAckPlayback(c1);
    c1.sendJson({ action: 'mic_state', enabled: true });
    await sleep(250);

    // Create a delegation that will still be in progress when the socket is killed.
    await streamPcm(c1, loadWavPcm16(join(audioDir, 'p7_task.wav')), { taggedV1: true, realtime: true });
    log('p7_task audio streamed; waiting for delegation…');
    const deadline = c1.elapsed() + 30000;
    let createdEv = null;
    while (c1.elapsed() < deadline) { createdEv = c1.events.find((e) => e.frame.action === 'session.delegation.created') ?? null; if (createdEv) break; await sleep(100); }
    if (!createdEv) throw new Error('no delegation created before disconnect');
    rec.delegationBeforeDisconnect = { ms: createdEv.ms, t: createdEv.t, frame: redact(createdEv.frame, cfg.apiKey) };
    const D1 = createdEv.frame.data?.delegation?.id; rec.delegationId = D1;
    log('delegation created:', D1, 'objective:', JSON.stringify(createdEv.frame.data?.objective));

    // Progress append acknowledged before the disconnect; this exact frame (same event_id) will be replayed after reconnect.
    const E1 = randomUUID();
    const frameE1 = { action: 'session.thinking.append', event_id: E1, delegation_id: D1, content: '进度：正在构思关于春天的短诗。', status: 'in_progress' };
    rec.beforeDisconnectAppend = { frame: { ...frameE1, content: '<see contentPreview>' }, contentPreview: frameE1.content, result: await appendAndWait(c1, frameE1, 'session.thinking.appended', 6000) };
    log('pre-disconnect append:', rec.beforeDisconnectAppend.result.result);
    await sleep(600);

    const t0 = Date.now();
    rec.disconnectAt = nowIso(); rec.disconnectEpochMs = t0;
    c1.terminate();
    await sleep(250);
    rec.oldCloseInfo = c1.closeInfo;
    log('c1 terminated; closeInfo=', JSON.stringify(c1.closeInfo));
    ack1.stop();

    // Immediate reconnect attempt with the original session id.
    c2 = new ProbeClient('P7-immediate-new');
    rec.reattachAttempts = [];
    const connected = await connectFromDisconnect(c2, t0, rec.reattachAttempts);
    rec.connectedImmediately = connected;
    if (!connected) throw new Error('could not reconnect after abrupt disconnect (see reattachAttempts)');
    const a2 = await attach(c2, { session_id: S1, memory_scope: 'user', delegation: { type: 'client' } }, 12000);
    rec.reattach = { atMsAfterDisconnect: Date.now() - t0, attachAt: nowIso(), attachResult: redact(a2, cfg.apiKey) };
    const attached2 = a2.frame?.action === 'session_attached';
    const S2 = attached2 ? a2.frame.data.session_id : null;
    rec.reattachedSessionId = S2; rec.sameSessionIdRestored = S2 === S1;
    log('immediate reattach at +' + rec.reattach.atMsAfterDisconnect + 'ms:', JSON.stringify(redact(a2.frame ?? a2, cfg.apiKey)).slice(0, 360));
    await sleep(1800);
    rec.followupFramesAfterReattach = evSummary(c2);
    log('followup frames after reattach:', rec.followupFramesAfterReattach.map((e) => e.action).join(',') || '∅');
    const ack2 = autoAckPlayback(c2);

    if (attached2) {
      // (a) Replay the exact previously-acked frame (same event_id) after reconnect.
      rec.resendE1_sameEventId = await appendAndWait(c2, frameE1, 'session.thinking.appended', 6000);
      log('resend E1 same event_id after reconnect:', rec.resendE1_sameEventId.result, rec.resendE1_sameEventId.ackFrame ? JSON.stringify(rec.resendE1_sameEventId.ackFrame.data) : JSON.stringify(rec.resendE1_sameEventId.errorFrame));
      // (b) New event id on the old delegation id after reconnect.
      const frameE2 = { action: 'session.thinking.append', event_id: randomUUID(), delegation_id: D1, content: '重连后的新进度：正在写第一句。', status: 'in_progress' };
      rec.newE2_oldDelegation = { ...(await appendAndWait(c2, frameE2, 'session.thinking.appended', 6000)), sentPreview: { action: frameE2.action, event_id: frameE2.event_id, delegation_id: D1, status: frameE2.status } };
      log('new E2 on old delegation after reconnect:', rec.newE2_oldDelegation.result, JSON.stringify(rec.newE2_oldDelegation.errorFrame ?? rec.newE2_oldDelegation.ackFrame)?.slice(0, 250));
      // (c) Try to finish the old delegation with a final result after reconnect.
      const frameE3 = { action: 'session.commentary.append', event_id: randomUUID(), delegation_id: D1, content: '春眠不觉晓，处处闻啼鸟。夜来风雨声，花落知多少。', status: 'completed' };
      rec.finalE3_oldDelegation = { ...(await appendAndWait(c2, frameE3, 'session.commentary.appended', 6000)), sentPreview: { action: frameE3.action, event_id: frameE3.event_id, delegation_id: D1, status: frameE3.status } };
      log('final E3 on old delegation after reconnect:', rec.finalE3_oldDelegation.result, JSON.stringify(rec.finalE3_oldDelegation.errorFrame ?? rec.finalE3_oldDelegation.ackFrame)?.slice(0, 250));
      await sleep(500);

      // (d) Instruction persistence: ask the codeword WITHOUT sending any session.update after reattach.
      if (rec.sameSessionIdRestored) {
        c2.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
        await sleep(200);
        c2.sendJson({ action: 'mic_state', enabled: true });
        await sleep(200);
        const evIdx = c2.events.length; const startMs = c2.elapsed();
        await streamPcm(c2, loadWavPcm16(join(audioDir, 'p7_codeword.wav')), { taggedV1: true, realtime: true });
        let ended = null;
        const d2 = c2.elapsed() + 18000;
        while (c2.elapsed() < d2) { ended = c2.events.slice(evIdx).find((e) => e.frame.action === 'response.ended' || e.frame.action === 'response.done') ?? null; if (ended) break; await sleep(100); }
        await sleep(700);
        const after = c2.events.slice(evIdx);
        rec.instructionPersistence = {
          note: '重连后未重发 session.update，仅恢复 media.mode/mic_state 后播放“你的代号是什么？请只回答代号。”',
          audioStartMs: startMs, endedAtMs: ended?.ms ?? null,
          inputTranscripts: after.filter((e) => /^input\.transcript\.(done|revised)$/.test(e.frame.action)).map((e) => e.frame.data?.text),
          outputTranscripts: after.filter((e) => /^output\.transcript\.(done|updated)$/.test(e.frame.action)).map((e) => ({ ms: e.ms, action: e.frame.action, text: e.frame.data?.text })),
          outputText: after.filter((e) => e.frame.action === 'output.transcript.done').map((e) => e.frame.data?.text).join(' '),
        };
        rec.instructionPersistence.codewordRecalled = /青松/.test(rec.instructionPersistence.outputText);
        log('instruction persistence after reattach: output=', JSON.stringify(rec.instructionPersistence.outputText));
      }
    }
    if (c2.ws?.readyState === 1) {
      rec.closeAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
      log('c2 session.closed:', JSON.stringify(rec.closeAck?.frame?.data ?? rec.closeAck).slice(0, 260));
    }
    rec.newCloseInfo = c2.closeInfo;
    ack2.stop();
    await sleep(1200); // let any late ack after session.close arrive in the artifact
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
    log('immediate case ERROR', e.message);
    try { c1.terminate(); } catch {} try { c2?.terminate(); } catch {}
  }
  rec.timelineOld = c1.timeline; rec.timelineNew = c2?.timeline ?? [];
  rec.endedAt = nowIso();
}

// ---------- Cases 2-4: delayed reattach after abrupt disconnect ----------
async function delayCase(label, delaySec) {
  const rec = out.cases[label] = { note: `terminate 后等待 ${delaySec}s 再用原 sessionId attach`, delaySec, startedAt: nowIso() };
  const cA = new ProbeClient(`P7-${label}-a`);
  let cB = null;
  try {
    await connectWithRetry(cA, {}, { delays: [1500, 3000, 6000, 12000, 20000, 30000], log: (x) => log(label, 'connect', JSON.stringify(x)) });
    const a = await attach(cA, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
    rec.originalAttach = redact(a.frame ?? a, cfg.apiKey);
    if (a.frame?.action !== 'session_attached') throw new Error('initial attach failed');
    const S = a.frame.data.session_id; rec.originalSessionId = S;
    await sleep(700);
    const t0 = Date.now();
    rec.disconnectAt = nowIso();
    cA.terminate();
    await sleep(250);
    rec.oldCloseInfo = cA.closeInfo;
    log(label, 'terminated original session', S, '; waiting', delaySec, 's');
    await sleep(delaySec * 1000);
    cB = new ProbeClient(`P7-${label}-b`);
    rec.reattachAttempts = [];
    const connected = await connectFromDisconnect(cB, t0, rec.reattachAttempts);
    if (!connected) throw new Error('could not reconnect (see reattachAttempts)');
    const a2 = await attach(cB, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 12000);
    rec.reattach = { observedDelaySec: (Date.now() - t0) / 1000, at: nowIso(), attachResult: redact(a2, cfg.apiKey) };
    if (a2.frame?.action === 'session_attached') {
      rec.reattachedSessionId = a2.frame.data.session_id; rec.sameSessionIdRestored = rec.reattachedSessionId === S;
    }
    log(label, 'reattach at +' + rec.reattach.observedDelaySec.toFixed(1) + 's:', JSON.stringify(redact(a2.frame ?? a2, cfg.apiKey)).slice(0, 360));
    await sleep(1300);
    rec.followupFrames = evSummary(cB);
    if (cB.ws?.readyState === 1) { rec.closeAck = redact(await closeSession(cB, { timeoutMs: 5000 }), cfg.apiKey); }
    rec.closeInfo = cB.closeInfo;
  } catch (e) {
    rec.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
    log(label, 'ERROR', e.message);
    try { cA.terminate(); } catch {} try { cB?.terminate(); } catch {}
  }
  rec.timelineA = cA.timeline; rec.timelineB = cB?.timeline ?? [];
  rec.endedAt = nowIso();
}

await delayCase('delay10', 10);
await sleep(800);
await delayCase('delay30', 30);
await sleep(800);
await delayCase('delay60', 60);

out.endedAt = nowIso();
out.artifact = saveArtifact('p7-reconnect', out);
log('saved', out.artifact);
process.exit(0);
