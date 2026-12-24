// P5c — fresh connection, single delegation: duplicate in_progress event_id, final-result length boundary (2001 rejected, 2000 CJK chars / 6000 UTF-8 bytes accepted), duplicate final, after-final append.
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, previewString } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P5c', title: 'delegation 最终结果长度边界与重复事件（新连接）', sdkVersion: SDK_VERSION, startedAt: nowIso(), steps: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const c = new ProbeClient('P5c-final-boundary');
const instructions = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';
let ack = null;
const info = (content) => ({ chars: Array.from(content).length, utf16Units: content.length, utf8Bytes: Buffer.byteLength(content, 'utf8') });

async function appendTest(id, delegationId, action, status, content, { expectAckAction, note = '', reuseEventId = null, timeoutMs = 6000 } = {}) {
  const frame = { action, event_id: reuseEventId ?? randomUUID(), delegation_id: delegationId, content, status };
  const received = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    received.push({ ms: item.ms, t: item.t, frame: redact(item.frame, cfg.apiKey) });
  });
  const sentMs = c.elapsed(); const sentAt = nowIso();
  c.sendJson(frame, `P5c:${id}`);
  while (c.elapsed() - sentMs < timeoutMs && !closed) {
    if (received.some((r) => r.frame.action === 'error' || r.frame.action === expectAckAction || r.frame.action === 'session.delegation.cancelled')) break;
    await sleep(30);
  }
  off();
  const ackFrame = received.find((r) => r.frame.action === expectAckAction) ?? null;
  const errFrame = received.find((r) => r.frame.action === 'error') ?? null;
  const rec = {
    id, sentAt, sentMs, elapsedMs: c.elapsed() - sentMs, note,
    result: errFrame ? 'error' : ackFrame ? 'acked' : closed ? 'closed' : 'timeout',
    sent: { action, event_id: frame.event_id, delegation_id: delegationId, status, contentPreview: previewString(content, 80), contentInfo: info(content) },
    ackFrame: ackFrame?.frame ?? null, errorFrame: errFrame?.frame ?? null,
    ackEventIdMatches: ackFrame ? ackFrame.frame.data?.client_event_id === frame.event_id : null,
    errorClientEventIdMatches: errFrame ? errFrame.frame.data?.error?.client_event_id === frame.event_id : null,
    closed: closed ?? undefined,
  };
  out.steps.push(rec);
  const detail = errFrame ? JSON.stringify(errFrame.frame.data) : ackFrame ? `ack=${JSON.stringify(ackFrame.frame.data).slice(0, 170)}` : closed ? `CLOSED ${closed.code}` : 'no response';
  console.log(`[${id}] ${rec.result} (${rec.elapsedMs}ms) chars=${rec.sent.contentInfo.chars} bytes=${rec.sent.contentInfo.utf8Bytes} ${detail.slice(0, 230)}`);
  if (closed) throw Object.assign(new Error(`socket closed during ${id}`), { closed });
  return { rec, frame };
}

try {
  await connectWithRetry(c, {}, { delays: [1500, 2500, 4500, 8000, 15000, 20000, 30000], log: (x) => console.log('connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await sleep(200);
  c.sendJson({ action: 'session.update', session: { instructions } });
  out.sessionUpdated = redact(await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
  ack = autoAckPlayback(c);
  c.sendJson({ action: 'mic_state', enabled: true });
  await sleep(250);

  const pcm = loadWavPcm16(join(OUT_DIR, 'audio', 'p5c_task.wav'));
  const streamStart = c.elapsed();
  const st = await streamPcm(c, pcm, { taggedV1: true, realtime: true });
  out.audioInput = { fixture: 'out/audio/p5c_task.wav', text: '帮我派发一个后台任务，告诉我今天适合做什么运动，推荐两种就好。', stream: { ...st, startMs: streamStart, endMs: c.elapsed() } };
  console.log(`stream done at ${c.elapsed()}ms; waiting for delegation…`);
  const deadline = c.elapsed() + 30000; let created = null;
  while (c.elapsed() < deadline) { created = c.events.find((e) => e.frame.action === 'session.delegation.created') ?? null; if (created) break; await sleep(100); }
  if (!created) throw new Error('no delegation created within 30s');
  const dlgId = created.frame.data?.delegation?.id;
  out.delegationCreated = { ms: created.ms, t: created.t, frame: redact(created.frame, cfg.apiKey) };
  console.log(`delegation created id=${dlgId} at ${created.ms}ms objective=${JSON.stringify(created.frame.data?.objective)}`);
  await sleep(300);

  // 1) normal in_progress ack shape
  const first = await appendTest('in_progress_first', dlgId, 'session.thinking.append', 'in_progress', '进度：正在准备运动建议。', { expectAckAction: 'session.thinking.appended', note: '正常 progress' });
  // 2) duplicate in_progress with the SAME event_id and same payload
  await appendTest('in_progress_duplicate_same_event_id', dlgId, 'session.thinking.append', 'in_progress', '进度：正在准备运动建议。', { expectAckAction: 'session.thinking.appended', note: '同 event_id 重发已确认的 in_progress', reuseEventId: first.frame.event_id });
  // 3) new event after duplicate
  await appendTest('in_progress_new_after_duplicate', dlgId, 'session.thinking.append', 'in_progress', '进度：重复事件之后的正常新进度。', { expectAckAction: 'session.thinking.appended', note: '重复重发之后用新 event_id 继续' });
  // 4) final result 2001 ASCII chars → expect content_too_long (and does not terminate the delegation)
  const over = await appendTest('final_2001_ascii', dlgId, 'session.commentary.append', 'completed', 'z'.repeat(2001), { expectAckAction: 'session.commentary.appended', note: '最终结果 2001 Unicode chars（预期 content_too_long）' });
  if (over.rec.result === 'acked') {
    out.note = '2001 字符最终结果竟被接受；delegation 已 completed，无法再测 2000 字符最终结果';
    await appendTest('final_2001_duplicate_same_event_id', dlgId, 'session.commentary.append', 'completed', 'z'.repeat(2001), { expectAckAction: 'session.commentary.appended', note: '同 event_id 重发已确认的 2001 最终结果', reuseEventId: over.frame.event_id });
  } else {
    // 5) after rejection, a valid 2000-char final should still be accepted (CJK: 2000 chars = 6000 UTF-8 bytes → char-based limit check)
    const cjk = '好'.repeat(2000);
    const ok = await appendTest('final_2000_cjk_6000bytes', dlgId, 'session.commentary.append', 'completed', cjk, { expectAckAction: 'session.commentary.appended', note: '最终结果 2000 个中文字符 = 6000 UTF-8 字节（验证按 Unicode 字符计）' });
    // 6) duplicate final with same event_id
    await appendTest('final_duplicate_same_event_id', dlgId, 'session.commentary.append', 'completed', cjk, { expectAckAction: 'session.commentary.appended', note: '同 event_id 重发已确认的最终结果', reuseEventId: ok.frame.event_id });
    // 7) new append after terminal
    await appendTest('commentary_after_final', dlgId, 'session.commentary.append', 'in_progress', '完成后追加的进度。', { expectAckAction: 'session.commentary.appended', note: '完成后继续 append in_progress' });
    if (ok.rec.result === 'error') {
      // CJK 2000 rejected unexpectedly: try ASCII 2000 to see whether the final has a different limit/byte behavior.
      await appendTest('final_2000_ascii_after_cjk_reject', dlgId, 'session.commentary.append', 'completed', 'y'.repeat(2000), { expectAckAction: 'session.commentary.appended', note: '中文 2000 被拒后对照 ASCII 2000' });
    }
  }
  await sleep(1000);
  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: redact(e.frame.data ?? null, cfg.apiKey) })).filter((e) => e.action !== 'response.audio.context');
  out.binarySummary = { chunkCount: c.binary.length, totalBytes: c.binary.reduce((a, b) => a + b.size, 0), contexts: ack.contexts.length, pendingContexts: ack.pending.length, playbackAcksSent: ack.sent.length };
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
  ack.stop();
} catch (e) {
  out.error = { message: e.message, closed: e.closed ?? null, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
  console.log('P5c ERROR', e.message);
  c.terminate();
  try { ack?.stop(); } catch {}
}
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p5c-delegation-final-boundary', out);
console.log('saved', out.artifact);
process.exit(0);
