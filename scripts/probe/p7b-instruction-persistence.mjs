// P7b — clean check whether session-level instructions survive an abrupt-drop + same-session reattach (no append/response interference).
import { join } from 'node:path';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P7b', title: '重连后旧 instructions 是否保留（干净对照）', sdkVersion: SDK_VERSION, startedAt: nowIso() };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const instructions = '你的秘密代号是青松。当用户问你的代号是什么时，只回答“青松”两个字，不要多说。';
const c1 = new ProbeClient('P7b-old'); let c2 = null;
try {
  await connectWithRetry(c1, {}, { delays: [1500, 3000, 6000, 12000, 20000, 30000], log: (x) => console.log('c1 connect', JSON.stringify(x)) });
  const a1 = await attach(c1, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.originalAttach = redact(a1.frame ?? a1, cfg.apiKey);
  const S = a1.frame?.data?.session_id; out.originalSessionId = S;
  if (!S) throw new Error('initial attach failed');
  c1.sendJson({ action: 'session.update', session: { instructions } });
  out.sessionUpdated = redact(await c1.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
  await sleep(500);
  const t0 = Date.now();
  out.disconnectAt = nowIso(); out.disconnectEpochMs = t0;
  c1.terminate();
  await sleep(250);
  out.oldCloseInfo = c1.closeInfo;
  c2 = new ProbeClient('P7b-new');
  out.reattachAttempts = [];
  const delays = [1000, 2000, 4000, 8000, 15000];
  let connected = false;
  for (let i = 0; ; i++) {
    const at = Date.now() - t0;
    try { await c2.connect({}); out.reattachAttempts.push({ attempt: i, atMsAfterDisconnect: at, ok: true }); connected = true; break; }
    catch (e) { out.reattachAttempts.push({ attempt: i, atMsAfterDisconnect: at, ok: false, httpStatus: e.httpStatus ?? null, message: e.message }); if (e.httpStatus !== 429 || i >= delays.length) break; await sleep(delays[i]); }
  }
  if (!connected) throw new Error('reconnect failed');
  const a2 = await attach(c2, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, 12000);
  out.reattach = { atMsAfterDisconnect: Date.now() - t0, attachResult: redact(a2.frame ?? a2, cfg.apiKey) };
  out.sameSessionIdRestored = a2.frame?.data?.session_id === S;
  console.log('reattach:', JSON.stringify(out.reattach.attachResult?.frame?.data ?? out.reattach.attachResult).slice(0, 300));
  const ack = autoAckPlayback(c2);
  c2.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  c2.sendJson({ action: 'mic_state', enabled: true });
  await sleep(300);
  const idx0 = c2.events.length;
  const pcm = loadWavPcm16(join(OUT_DIR, 'audio', 'p7_codeword.wav'));
  out.audioInput = { fixture: 'out/audio/p7_codeword.wav', text: '你的代号是什么？请只回答代号。', durationMs: pcm.length / 2 / 16000 * 1000 };
  await streamPcm(c2, pcm, { taggedV1: true, realtime: true });
  let ended = null; const deadline = c2.elapsed() + 22000;
  while (c2.elapsed() < deadline) { ended = c2.events.slice(idx0).find((e) => e.frame.action === 'response.ended' || e.frame.action === 'response.done') ?? null; if (ended) break; await sleep(100); }
  await sleep(900);
  const evs = c2.events.slice(idx0);
  out.afterReattachEvents = evs.map((e) => ({ ms: e.ms, action: e.frame.action, data: redact(e.frame.data ?? null, cfg.apiKey) })).filter((e) => e.action !== 'response.audio.context');
  out.inputTranscripts = evs.filter((e) => /^input\.transcript\.(done|revised)$/.test(e.frame.action)).map((e) => e.frame.data?.text);
  out.outputTranscripts = evs.filter((e) => /^output\.transcript\.(done|updated)$/.test(e.frame.action)).map((e) => ({ ms: e.ms, action: e.frame.action, text: e.frame.data?.text }));
  out.outputText = evs.filter((e) => e.frame.action === 'output.transcript.done').map((e) => e.frame.data?.text).join(' ');
  out.codewordRecalled = /青松/.test(out.outputText);
  console.log('codeword recalled after reattach WITHOUT resending session.update:', out.codewordRecalled, '| output:', JSON.stringify(out.outputText));
  out.closeAck = redact(await closeSession(c2, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c2.closeInfo; ack.stop();
} catch (e) { out.error = { message: e.message }; console.log('P7b ERROR', e.message); try { c1.terminate(); } catch {} try { c2?.terminate(); } catch {} }
out.timelineOld = c1.timeline; out.timelineNew = c2?.timeline ?? [];
out.endedAt = nowIso();
out.artifact = saveArtifact('p7b-instruction-persistence', out);
console.log('saved', out.artifact);
process.exit(0);
