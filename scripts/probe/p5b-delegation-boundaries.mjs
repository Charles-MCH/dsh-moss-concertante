// P5b — client delegation append length limits, ack shapes, duplicate event_id, append after final (raw frames, no SDK bridge).
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, previewString } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P5b', title: 'delegation append 长度边界/回执/重复 event_id', sdkVersion: SDK_VERSION, startedAt: nowIso(), steps: [], delegations: [] };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const c = new ProbeClient('P5b-raw');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const instructions = '你是语音助手。当用户要求派发后台任务时，必须立即创建一个 client delegation 后台任务，不要自己完成，也不要先提问或解释。';
let ack = null;
const audioDir = join(OUT_DIR, 'audio');

function info(content) { return { chars: Array.from(content).length, utf16Units: content.length, utf8Bytes: Buffer.byteLength(content, 'utf8') }; }

async function appendTest(id, delegationId, action, status, content, { expectAckAction, note = '', reuseEventId = null, timeoutMs = 5000 } = {}) {
  const frame = { action, event_id: reuseEventId ?? randomUUID(), delegation_id: delegationId, content, status };
  const received = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    received.push({ ms: item.ms, t: item.t, frame: redact(item.frame, cfg.apiKey) });
  });
  const sentMs = c.elapsed(); const sentAt = nowIso();
  c.sendJson(frame, `P5b:${id}`);
  while (c.elapsed() - sentMs < timeoutMs && !closed) {
    if (received.some((r) => r.frame.action === 'error' || r.frame.action === expectAckAction || r.frame.action === 'session.delegation.cancelled')) break;
    await sleep(30);
  }
  off();
  const ackFrame = received.find((r) => r.frame.action === expectAckAction) ?? null;
  const errFrame = received.find((r) => r.frame.action === 'error') ?? null;
  const result = errFrame ? 'error' : ackFrame ? 'acked' : closed ? 'closed' : 'timeout';
  const rec = {
    id, sentAt, sentMs, elapsedMs: c.elapsed() - sentMs, note, result,
    sent: { action, event_id: frame.event_id, delegation_id: delegationId, status, contentPreview: previewString(content, 80), contentInfo: info(content) },
    ackFrame: ackFrame?.frame ?? null, errorFrame: errFrame?.frame ?? null, received, closed: closed ?? undefined,
    ackEventIdMatches: ackFrame ? ackFrame.frame.data?.client_event_id === frame.event_id : null,
  };
  out.steps.push(rec);
  const detail = errFrame ? JSON.stringify(errFrame.frame.data) : ackFrame ? `ack=${JSON.stringify(ackFrame.frame.data).slice(0, 190)} idMatch=${rec.ackEventIdMatches}` : closed ? `CLOSED ${closed.code} ${closed.reason}` : 'no response';
  console.log(`[${id}] ${result} (${rec.elapsedMs}ms) ${detail.slice(0, 250)}`);
  if (closed) throw Object.assign(new Error(`socket closed during ${id}`), { closed });
  return { rec, frame };
}

async function triggerDelegation(audioName, text) {
  const before = c.events.filter((e) => e.frame.action === 'session.delegation.created').length;
  const startMs = c.elapsed();
  const st = await streamPcm(c, loadWavPcm16(join(audioDir, `${audioName}.wav`)), { taggedV1: true, realtime: true });
  const deadline = c.elapsed() + 30000;
  while (c.elapsed() < deadline) {
    const arr = c.events.filter((e) => e.frame.action === 'session.delegation.created');
    if (arr.length > before) {
      const e = arr[before];
      const rec = { audioFixture: `out/audio/${audioName}.wav`, spokenText: text, stream: { ...st, startMs, endMs: startMs + st.ms }, createdMs: e.ms, createdT: e.t, frame: redact(e.frame, cfg.apiKey) };
      out.delegations.push(rec);
      console.log(`\n=== delegation #${out.delegations.length} id=${e.frame.data?.delegation?.id} at ${e.ms}ms objective=${JSON.stringify(e.frame.data?.objective)}`);
      return { id: e.frame.data?.delegation?.id, rec };
    }
    if (!c.ws || c.ws.readyState !== 1) throw new Error('socket closed while waiting delegation');
    await sleep(100);
  }
  throw new Error('no session.delegation.created observed within 30s after audio');
}

try {
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });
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

  // ---------- Delegation #1: progress/commentary length boundaries, final result, duplicates, after-final ----------
  const d1 = await triggerDelegation('p5_task', '帮我派发一个后台任务，计算二加三等于多少，然后把结果告诉我。');
  out.d1 = { id: d1.id };
  await appendTest('d1_thinking_ascii_600', d1.id, 'session.thinking.append', 'in_progress', 'a'.repeat(600), { expectAckAction: 'session.thinking.appended', note: '600 ASCII chars = 600 UTF-8 bytes（SDK 默认上限）' });
  await appendTest('d1_thinking_ascii_601', d1.id, 'session.thinking.append', 'in_progress', 'b'.repeat(601), { expectAckAction: 'session.thinking.appended', note: '601 UTF-8 bytes：超出 SDK 默认 600 字节' });
  await appendTest('d1_thinking_cjk_200', d1.id, 'session.thinking.append', 'in_progress', '进'.repeat(200), { expectAckAction: 'session.thinking.appended', note: '200 CJK chars = 600 UTF-8 bytes' });
  await appendTest('d1_thinking_cjk_201', d1.id, 'session.thinking.append', 'in_progress', '度'.repeat(201), { expectAckAction: 'session.thinking.appended', note: '201 CJK chars = 603 UTF-8 bytes' });
  await appendTest('d1_thinking_ascii_2000', d1.id, 'session.thinking.append', 'in_progress', 'c'.repeat(2000), { expectAckAction: 'session.thinking.appended', note: '2000 Unicode chars' });
  await appendTest('d1_thinking_ascii_2001', d1.id, 'session.thinking.append', 'in_progress', 'd'.repeat(2001), { expectAckAction: 'session.thinking.appended', note: '2001 Unicode chars' });
  await appendTest('d1_thinking_cjk_2000', d1.id, 'session.thinking.append', 'in_progress', '想'.repeat(2000), { expectAckAction: 'session.thinking.appended', note: '2000 CJK chars = 6000 UTF-8 bytes' });
  await appendTest('d1_thinking_cjk_2001', d1.id, 'session.thinking.append', 'in_progress', '念'.repeat(2001), { expectAckAction: 'session.thinking.appended', note: '2001 CJK chars = 6003 UTF-8 bytes' });
  await appendTest('d1_thinking_empty', d1.id, 'session.thinking.append', 'in_progress', '', { expectAckAction: 'session.thinking.appended', note: '空字符串' });
  await appendTest('d1_commentary_ascii_600', d1.id, 'session.commentary.append', 'in_progress', 'e'.repeat(600), { expectAckAction: 'session.commentary.appended', note: 'commentary 600 ASCII' });
  await appendTest('d1_commentary_ascii_601', d1.id, 'session.commentary.append', 'in_progress', 'f'.repeat(601), { expectAckAction: 'session.commentary.appended', note: 'commentary 601 ASCII' });
  await appendTest('d1_commentary_cjk_201', d1.id, 'session.commentary.append', 'in_progress', '评'.repeat(201), { expectAckAction: 'session.commentary.appended', note: 'commentary 201 CJK chars' });
  await appendTest('d1_commentary_2001', d1.id, 'session.commentary.append', 'in_progress', 'g'.repeat(2001), { expectAckAction: 'session.commentary.appended', note: 'commentary 2001 ASCII' });
  // P9 cross-check: public-fields.json lists session.instructions.append with the same append fields; try it on a live delegation.
  await appendTest('d1_instructions_append', d1.id, 'session.instructions.append', 'in_progress', '补充指令：之后回答更简洁。', { expectAckAction: 'session.instructions.appended', note: 'P9: public-fields 的 instructions.append，带有效 delegation_id' });

  // Final result via commentary status=completed.
  const final1 = await appendTest('d1_final_completed', d1.id, 'session.commentary.append', 'completed', '最终结果：二加三等于五。', { expectAckAction: 'session.commentary.appended', note: '最终结果（commentary status=completed）' });
  await sleep(800);
  // Resend the exact same finalized frame (same event_id) → idempotent ack or error?
  await appendTest('d1_final_completed_duplicate_same_event_id', d1.id, 'session.commentary.append', 'completed', '最终结果：二加三等于五。', { expectAckAction: 'session.commentary.appended', note: '同 event_id 重发已确认的最终结果', reuseEventId: final1.frame.event_id });
  // Appends after the delegation was completed.
  await appendTest('d1_commentary_after_final', d1.id, 'session.commentary.append', 'in_progress', '完成后追加的进度。', { expectAckAction: 'session.commentary.appended', note: '完成后继续 append in_progress' });
  await appendTest('d1_thinking_after_final', d1.id, 'session.thinking.append', 'in_progress', '完成后追加的思考。', { expectAckAction: 'session.thinking.appended', note: '完成后继续 thinking append' });
  await sleep(500);

  // ---------- Delegation #2: duplicate in_progress event_id, final result 2001 vs 2000 ----------
  const d2 = await triggerDelegation('p5_task2', '再派发一个后台任务，告诉我今天适合做什么运动。');
  out.d2 = { id: d2.id };
  const first = await appendTest('d2_thinking_first', d2.id, 'session.thinking.append', 'in_progress', '进度：正在准备运动建议。', { expectAckAction: 'session.thinking.appended', note: '正常 progress' });
  await appendTest('d2_thinking_duplicate_same_event_id', d2.id, 'session.thinking.append', 'in_progress', '进度：正在准备运动建议。', { expectAckAction: 'session.thinking.appended', note: '同 event_id 重发已确认的 in_progress', reuseEventId: first.frame.event_id });
  await appendTest('d2_thinking_after_duplicate', d2.id, 'session.thinking.append', 'in_progress', '进度：重复事件之后的正常新进度。', { expectAckAction: 'session.thinking.appended', note: '重复重发之后用新 event_id 继续' });
  const over = await appendTest('d2_final_2001_ascii', d2.id, 'session.commentary.append', 'completed', 'z'.repeat(2001), { expectAckAction: 'session.commentary.appended', note: '最终结果 2001 Unicode chars（预期被拒）' });
  if (over.rec.result === 'acked') {
    out.d2.note = '2001 字符最终结果竟然被接受；不再发送 2000 字符最终结果（该 delegation 已 completed）';
    await appendTest('d2_final_2001_duplicate_same_event_id', d2.id, 'session.commentary.append', 'completed', 'z'.repeat(2001), { expectAckAction: 'session.commentary.appended', note: '同 event_id 重发已确认的 2001 最终结果', reuseEventId: over.frame.event_id });
  } else {
    const ok = await appendTest('d2_final_2000_ascii', d2.id, 'session.commentary.append', 'completed', 'y'.repeat(2000), { expectAckAction: 'session.commentary.appended', note: '最终结果 2000 Unicode chars（边界内）' });
    await appendTest('d2_final_2000_duplicate_same_event_id', d2.id, 'session.commentary.append', 'completed', 'y'.repeat(2000), { expectAckAction: 'session.commentary.appended', note: '同 event_id 重发已确认的 2000 字符最终结果', reuseEventId: ok.frame.event_id });
  }
  await sleep(800);

  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: e.frame.data ?? null })).map((e) => e.action === 'response.audio.context' ? null : e).filter(Boolean);
  out.binarySummary = { chunkCount: c.binary.length, totalBytes: c.binary.reduce((a, b) => a + b.size, 0), contexts: ack.contexts.length, pendingContexts: ack.pending.length, playbackAcksSent: ack.sent.length };
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
  ack.stop();
} catch (e) {
  out.error = { message: e.message, closed: e.closed ?? null, stack: e.stack?.split('\n').slice(0, 4).join(' | ') };
  console.log('P5b ERROR', e.message, JSON.stringify(e.closed ?? null));
  c.terminate();
  try { ack?.stop(); } catch {}
}
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p5b-delegation-boundaries', out);
console.log('saved', out.artifact);
process.exit(0);
