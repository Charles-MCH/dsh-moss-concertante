// P5 — client delegation normal flow through the official attachDelegation() bridge:
// speech request → session.delegation.created → run(task,{signal,reportProgress,limits}) → thinking/commentary append + ack → final result append + ack.
import { join } from 'node:path';
import { attachDelegation } from '@mossai/mosslive';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, summarizeOutbound } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P5', title: 'client delegation 正常流程（官方 attachDelegation）', sdkVersion: SDK_VERSION, startedAt: nowIso() };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const c = new ProbeClient('P5-bridge');
const bridgeErrors = [];
const runCalls = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const instructions = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';

try {
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });

  // Record frames the SDK bridge sends through socket.send (attachDelegation calls socket.send(JSON.stringify(frame), cb)).
  const origSend = c.ws.send.bind(c.ws);
  c.ws.send = (data, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    if (typeof data === 'string') {
      try { const f = JSON.parse(data); c.timeline.push({ t: nowIso(), ms: c.elapsed(), dir: 'out', kind: 'json', via: 'sdk-bridge', frame: summarizeOutbound(f) }); } catch {}
    }
    return origSend(data, opts, cb);
  };

  const bridge = attachDelegation({
    socket: c.ws,
    run: async (task, ctx) => {
      const started = { at: nowIso(), ms: c.elapsed(), task: JSON.parse(JSON.stringify(task)), limits: ctx.limits, signalAborted: ctx.signal.aborted };
      runCalls.push(started);
      console.log(`[${c.elapsed()}ms] run() invoked: delegationId=${task.delegationId} purpose=${task.purpose} objective=${JSON.stringify(task.objective)} contextLen=${task.context?.length}`);
      let r1, r2;
      try {
        r1 = ctx.reportProgress('进度一：已开始计算。');
        await sleep(500);
        r2 = ctx.reportProgress('进度二：正在核对计算结果，马上就好。', { spoken: true });
        await sleep(500);
      } catch (e) {
        started.progressError = { message: e.message, code: e.code ?? null };
      }
      started.reportProgressReturns = { thinking_in_progress: r1, commentary_spoken_in_progress: r2 };
      started.signalAbortedAtReturn = ctx.signal.aborted;
      started.returnedMs = c.elapsed();
      // Give the bridge a moment so acks for progress can be observed before the final append is queued.
      await sleep(300);
      return '任务完成：二加三等于五。';
    },
    onError: (e) => { bridgeErrors.push({ ms: c.elapsed(), at: nowIso(), code: e.code }); console.log(`[${c.elapsed()}ms] bridge onError: ${e.code}`); },
    ackTimeoutMs: 15000,
    executionTimeoutMs: 120000,
    cancelGraceMs: 5000,
  });
  out.bridgeOptions = { ackTimeoutMs: 15000, executionTimeoutMs: 120000, cancelGraceMs: 5000, maxProgressBytes: 600, maxConcurrency: 1, maxQueue: 8 };

  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  out.bridgeSessionIdAfterAttach = bridge.sessionId;
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  console.log('attached:', JSON.stringify(redact(a.frame.data, cfg.apiKey)));

  c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  c.sendJson({ action: 'session.update', session: { instructions } });
  const su = await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message }));
  out.sessionUpdated = redact(su.frame ?? su, cfg.apiKey);
  console.log('session.updated:', JSON.stringify(out.sessionUpdated?.frame?.data ?? out.sessionUpdated?.data ?? out.sessionUpdated).slice(0, 200));
  const ack = autoAckPlayback(c);
  c.sendJson({ action: 'mic_state', enabled: true });
  await sleep(250);

  const pcm = loadWavPcm16(join(OUT_DIR, 'audio', 'p5_task.wav'));
  out.audioInput = { fixture: 'out/audio/p5_task.wav', text: '帮我派发一个后台任务，计算二加三等于多少，然后把结果告诉我。', durationMs: pcm.length / 2 / 16000 * 1000 };
  const streamStartMs = c.elapsed();
  const st = await streamPcm(c, pcm, { taggedV1: true, realtime: true });
  out.audioInput.stream = { ...st, startMs: streamStartMs, endMs: c.elapsed() };
  console.log(`stream done at ${c.elapsed()}ms; waiting for delegation…`);

  // Wait for the model to create a delegation and the bridge to invoke run().
  const deadline = c.elapsed() + 30000;
  while (c.elapsed() < deadline && runCalls.length === 0) await sleep(100);
  out.delegationCreated = c.events.filter((e) => e.frame.action === 'session.delegation.created').map((e) => ({ ms: e.ms, t: e.t, frame: redact(e.frame, cfg.apiKey) }));
  console.log('delegation.created count:', out.delegationCreated.length, 'run invoked:', runCalls.length);
  if (runCalls.length === 0) throw new Error('no delegation/run observed within deadline');

  // Wait until local execution settles and all pending appends are acknowledged (or timeout).
  const settleDeadline = c.elapsed() + 20000;
  while (c.elapsed() < settleDeadline) {
    if (!bridge.closed && bridge.stats.pending === 0 && bridge.stats.active === 0 && bridge.stats.queued === 0) break;
    await sleep(60);
  }
  await sleep(500);

  out.runCalls = runCalls;
  out.bridgeErrors = bridgeErrors;
  out.bridgeState = { sessionId: bridge.sessionId, closed: bridge.closed, stats: bridge.stats };
  out.bridgeOutbound = c.timeline.filter((e) => e.via === 'sdk-bridge');
  const acks = c.events.filter((e) => ['session.thinking.appended', 'session.commentary.appended', 'session.instructions.appended', 'error'].includes(e.frame.action));
  out.ackEvents = acks.map((e) => ({ ms: e.ms, t: e.t, frame: redact(e.frame, cfg.apiKey) }));
  // Correlate each bridge outbound event_id with its ack.
  out.appendCorrelation = out.bridgeOutbound.filter((e) => String(e.frame?.action).endsWith('.append')).map((e) => {
    const id = e.frame.event_id; const ackFrame = acks.find((x) => x.frame.data?.client_event_id === id || x.frame.data?.error?.client_event_id === id);
    return { event_id: id, action: e.frame.action, delegation_id: e.frame.delegation_id, status: e.frame.status, contentPreview: e.frame.content, sentMs: e.ms, acked: !!ackFrame, ackMs: ackFrame?.ms ?? null, ackAction: ackFrame?.frame?.action ?? null, ackData: ackFrame ? redact(ackFrame.frame.data, cfg.apiKey) : null };
  });
  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: e.frame.data ?? null })).map((e) => e.action === 'response.audio.context' ? null : e).filter(Boolean);
  out.binarySummary = { chunkCount: c.binary.length, totalBytes: c.binary.reduce((a, b) => a + b.size, 0), pendingContexts: ack.pending.length };
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.bridgeStateAfterClose = { closed: bridge.closed, stats: bridge.stats };
  try { await bridge.close(); } catch (e) { out.bridgeCloseError = { message: e.message, code: e.code ?? null }; }
  out.bridgeErrorsFinal = bridgeErrors;
  out.closeInfo = c.closeInfo;
  ack.stop();
} catch (e) {
  out.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
  console.log('P5 ERROR', e.message);
  c.terminate();
}
out.bridgeErrors = bridgeErrors;
out.runCalls = runCalls;
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p5-delegation-bridge', out);
console.log('saved', out.artifact);
process.exit(0);
