// P6 — client-initiated session.delegation.cancel: does the server accept it, what does it answer, when does session.delegation.cancelled arrive, does the SDK bridge abort the run?
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { attachDelegation } from '@mossai/mosslive';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, summarizeOutbound } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P6', title: 'client delegation 取消', sdkVersion: SDK_VERSION, startedAt: nowIso() };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const c = new ProbeClient('P6-cancel');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const instructions = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';
const bridgeErrors = []; const runEvents = []; const abortEvents = [];

try {
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });
  const bridge = attachDelegation({
    socket: c.ws,
    run: async (task, ctx) => {
      runEvents.push({ type: 'invoked', ms: c.elapsed(), at: nowIso(), task: JSON.parse(JSON.stringify(task)), limits: ctx.limits });
      console.log(`[${c.elapsed()}ms] run() invoked task=${task.delegationId} objective=${JSON.stringify(task.objective)}`);
      try { const r = ctx.reportProgress('进度：开始处理这个后台任务。'); runEvents.push({ type: 'progress', ret: r, ms: c.elapsed() }); } catch (e) { runEvents.push({ type: 'progressError', message: e.message }); }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { runEvents.push({ type: 'holdTimeout', ms: c.elapsed() }); resolve('hold-timeout-unexpected'); }, 40000);
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const reason = ctx.signal.reason;
          abortEvents.push({ ms: c.elapsed(), at: nowIso(), code: reason?.code ?? null, name: reason?.name ?? null, message: reason?.message ?? String(reason) });
          runEvents.push({ type: 'abort', ms: c.elapsed(), code: reason?.code ?? null });
          console.log(`[${c.elapsed()}ms] run() signal abort: code=${reason?.code} name=${reason?.name}`);
          reject(reason ?? new Error('aborted'));
        }, { once: true });
      });
    },
    onError: (e) => { bridgeErrors.push({ ms: c.elapsed(), at: nowIso(), code: e.code }); console.log(`[${c.elapsed()}ms] bridge onError: ${e.code}`); },
    ackTimeoutMs: 15000, executionTimeoutMs: 120000, cancelGraceMs: 5000,
  });

  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  c.sendJson({ action: 'session.update', session: { instructions } });
  out.sessionUpdated = redact(await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
  const ack = autoAckPlayback(c);
  c.sendJson({ action: 'mic_state', enabled: true });
  await sleep(250);

  const pcm = loadWavPcm16(join(OUT_DIR, 'audio', 'p6_cancel.wav'));
  out.audioInput = { fixture: 'out/audio/p6_cancel.wav', text: '帮我派发一个后台任务，慢慢从一数到一百。', durationMs: pcm.length / 2 / 16000 * 1000 };
  await streamPcm(c, pcm, { taggedV1: true, realtime: true });
  console.log(`stream done at ${c.elapsed()}ms; waiting for delegation…`);
  const deadline = c.elapsed() + 30000;
  while (c.elapsed() < deadline && runEvents.filter((r) => r.type === 'invoked').length === 0) await sleep(100);
  const created = c.events.filter((e) => e.frame.action === 'session.delegation.created');
  out.delegationCreated = created.map((e) => ({ ms: e.ms, t: e.t, frame: redact(e.frame, cfg.apiKey) }));
  if (!created.length) throw new Error('no delegation created');
  const dlgId = created[created.length - 1].frame.data?.delegation?.id;
  out.delegationId = dlgId;
  // Let the delegated run stay active for a moment (in_progress ack observed), then cancel from the client.
  await sleep(1200);
  const cancelFrame = { action: 'session.delegation.cancel', delegation_id: dlgId };
  const cancelSentMs = c.elapsed(); const cancelSentAt = nowIso();
  out.cancelSent = { sentAt: cancelSentAt, sentMs: cancelSentMs, frame: cancelFrame };
  const idxBefore = c.events.length;
  c.sendJson(cancelFrame);
  let cancelledFrame = null; let errorFrame = null; let closed = null;
  const cancelDeadline = c.elapsed() + 10000;
  while (c.elapsed() < cancelDeadline && !closed) {
    const evs = c.events.slice(idxBefore);
    cancelledFrame = evs.find((e) => e.frame.action === 'session.delegation.cancelled') ?? null;
    errorFrame = evs.find((e) => e.frame.action === 'error') ?? null;
    if (cancelledFrame || errorFrame) break;
    if (!c.ws || c.ws.readyState !== 1) { closed = c.closeInfo; break; }
    await sleep(30);
  }
  out.cancelResponse = {
    cancelledFrame: cancelledFrame ? { ms: cancelledFrame.ms, t: cancelledFrame.t, frame: redact(cancelledFrame.frame, cfg.apiKey) } : null,
    errorFrame: errorFrame ? { ms: errorFrame.ms, t: errorFrame.t, frame: redact(errorFrame.frame, cfg.apiKey) } : null,
    cancelledLatencyMs: cancelledFrame ? cancelledFrame.ms - cancelSentMs : null,
    allFramesAfterCancel: c.events.slice(idxBefore).map((e) => ({ ms: e.ms, action: e.frame.action, data: redact(e.frame.data, cfg.apiKey) })).filter((e) => e.action !== 'response.audio.context'),
  };
  console.log('cancel response:', JSON.stringify(out.cancelResponse.cancelledFrame ?? out.cancelResponse.errorFrame ?? 'none within 10s').slice(0, 400));
  await sleep(1500);
  out.runEvents = runEvents;
  out.abortEvents = abortEvents;
  out.bridgeStateAfterCancel = { closed: bridge.closed, stats: bridge.stats };
  out.bridgeErrors = [...bridgeErrors];

  // Negative cases: cancel an already-cancelled delegation and an unknown delegation id.
  async function cancelAndObserve(label, delegationId) {
    const idx = c.events.length; const sentMs = c.elapsed();
    c.sendJson({ action: 'session.delegation.cancel', delegation_id: delegationId });
    await sleep(2500);
    const frames = c.events.slice(idx).map((e) => ({ ms: e.ms, action: e.frame.action, data: redact(e.frame.data, cfg.apiKey) })).filter((e) => e.action !== 'response.audio.context');
    return { label, sentAt: nowIso(), sentMs, delegationId, frames };
  }
  out.cancelAgainSameId = await cancelAndObserve('cancelled again: already-cancelled delegation id', dlgId);
  console.log('cancelAgain frames:', out.cancelAgainSameId.frames.map((f) => f.action).join(',') || '∅');
  out.cancelUnknownId = await cancelAndObserve('unknown delegation id', `dlg_m0_probe_${randomUUID().slice(0, 8)}`);
  console.log('cancelUnknown frames:', JSON.stringify(out.cancelUnknownId.frames).slice(0, 350));

  await sleep(500);
  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: e.frame.data ?? null })).map((e) => e.action === 'response.audio.context' ? null : e).filter(Boolean);
  out.bridgeStateFinal = { closed: bridge.closed, stats: bridge.stats };
  out.bridgeErrorsFinal = [...bridgeErrors];
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  try { await bridge.close(); } catch (e) { out.bridgeCloseError = { message: e.message, code: e.code ?? null }; }
  out.bridgeErrorsAfterClose = [...bridgeErrors];
  out.closeInfo = c.closeInfo;
  ack.stop();
} catch (e) {
  out.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
  console.log('P6 ERROR', e.message);
  c.terminate();
}
out.runEvents = runEvents; out.abortEvents = abortEvents; out.bridgeErrors = bridgeErrors;
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p6-cancel', out);
console.log('saved', out.artifact);
process.exit(0);
