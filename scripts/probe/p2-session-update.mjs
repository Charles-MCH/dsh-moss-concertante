// P2 — session.update field acceptance (official persona/instructions/tools vs RTA fields) + size boundaries.
// One persistent connection is reused; if the server closes it, the probe reconnects and continues.
import { ProbeClient, attach, closeSession, connectWithRetry, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, summarizeOutbound, fingerprint } from './lib.mjs';
import WebSocket from 'ws';

const cfg = getConfig();
const out = { probe: 'P2', title: 'session.update 字段接受度与长度边界', sdkVersion: SDK_VERSION, startedAt: nowIso(), connections: [], steps: [] };
const DELAYS = [1500, 2500, 4000, 8000, 15000, 20000, 30000];
let client = null;

function newConnection() {
  const c = new ProbeClient('P2');
  const rec = { startedAt: nowIso(), timeline: c.timeline };
  out.connections.push(rec);
  return { c, rec };
}
async function ensure() {
  if (client && client.ws && client.ws.readyState === WebSocket.OPEN) return client;
  const { c, rec } = newConnection();
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('  connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'session' }, 12000);
  rec.attachResult = a;
  if (!a.frame || a.frame.action !== 'session_attached') throw new Error(`attach failed: ${JSON.stringify(a)}`);
  rec.sessionId = a.frame.data.session_id;
  rec.attachedAt = a.t;
  client = c;
  return c;
}

async function step(id, frame, { stopOn = ['session.updated'], timeoutMs = 3500, payloadInfo, note = '' } = {}) {
  const c = await ensure();
  const frames = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    frames.push({ ms: item.ms, t: item.t, action: item.frame.action ?? item.frame.type ?? null, frame: redact(item.frame, cfg.apiKey) });
  });
  const started = c.elapsed(); const sentAt = nowIso();
  c.sendJson(frame, `P2:${id}`);
  while (c.elapsed() - started < timeoutMs && !closed) {
    if (frames.some((f) => f.action === 'error' || stopOn.includes(f.action))) break;
    await c.sleep(25);
  }
  off();
  const elapsedMs = c.elapsed() - started;
  const errorFrame = frames.find((f) => f.action === 'error') ?? null;
  const expected = frames.find((f) => stopOn.includes(f.action)) ?? null;
  let result;
  if (closed && !expected) result = 'closed';
  else if (errorFrame) result = 'error-frame';
  else if (expected) {
    if (expected.action === 'session.updated' && expected.frame?.data?.error) result = 'rejected-in-session.updated';
    else result = 'accepted';
  } else result = 'no-response';
  const stepRec = {
    id, note, sentAt, elapsedMs, result, sent: summarizeOutbound(frame), ...(payloadInfo ? { payloadInfo } : {}),
    received: frames,
  };
  if (errorFrame) stepRec.error = errorFrame.frame?.data ?? errorFrame.frame;
  if (closed) { stepRec.closed = closed; stepRec.connectionEnded = true; client = null; }
  out.steps.push(stepRec);
  const briefIn = frames.map((f) => `${f.action}${f.frame?.data?.error ? `(error=${JSON.stringify(f.frame.data.error).slice(0, 120)})` : ''}`).join(',') || '∅';
  console.log(`[${id}] ${result} (${elapsedMs}ms) in: ${briefIn.slice(0, 260)}${closed ? ` CLOSED ${closed.code} ${closed.reason}` : ''}`);
  return stepRec;
}

const echoTool = { type: 'function', name: 'echo', description: '回声测试工具，返回传入的文本', parameters: { type: 'object', properties: { text: { type: 'string', description: '要回显的文本' } }, required: ['text'] } };

try {
  await ensure();
  // --- baseline & official single fields ---
  await step('baseline_empty_session', { action: 'session.update', session: {} }, { note: '空 session 对象作为基线' });
  await step('official_persona', { action: 'session.update', session: { persona: { name: '小莫', aliases: ['莫莫'], prompt: '你是小莫，一个简洁的语音测试助手。' } } }, { note: '官方示例字段 persona{name,aliases,prompt}' });
  await step('official_instructions', { action: 'session.update', session: { instructions: '请用简洁的中文回答。' } }, { note: '官方示例字段 instructions（短）' });
  await step('official_tools', { action: 'session.update', session: { tools: [echoTool] } }, { note: '官方示例字段 tools: [echo function]' });
  await step('official_combo', { action: 'session.update', session: { persona: { name: '小莫', prompt: '你是小莫，一个简洁的语音测试助手。' }, instructions: '请用简洁的中文回答。用户说“测试工具”时调用 echo。', tools: [echoTool] } }, { note: '官方三件套一起发' });

  // --- RTA session fields, one at a time ---
  await step('rta_scenario', { action: 'session.update', session: { scenario: { preset: 'normal' } } }, { note: 'RTA buildSessionUpdate: scenario.preset' });
  await step('rta_reply_language', { action: 'session.update', session: { reply_language: 'zh' } }, { note: 'RTA buildSessionUpdate: reply_language' });
  await step('rta_idle_timeout_s', { action: 'session.update', session: { idle_timeout_s: 30 } }, { note: 'RTA buildSessionUpdate: idle_timeout_s' });
  await step('rta_wake_policy', { action: 'session.update', session: { wake_policy: { type: 'speech' } } }, { note: 'RTA buildSessionUpdate: wake_policy.type' });
  await step('rta_combo_fields', { action: 'session.update', session: { scenario: { preset: 'normal', description: '日常对话' }, reply_language: 'auto', idle_timeout_s: 30, wake_policy: { type: 'speech' } } }, { note: 'RTA 四个 session 字段一起发（仍不含官方 persona）' });

  // --- RTA out-of-session actions ---
  await step('rta_change_voice', { action: 'change_voice', voice_name: 'alloy' }, { stopOn: ['voice_changed', 'session.updated'], timeoutMs: 3500, note: 'RTA: change_voice{voice_name:alloy}' });
  await step('rta_media_configure_48k', { action: 'media.configure', profile: 'standard', output_audio: { format: 'pcm16', sample_rate: 48000 }, input_audio: { format: 'pcm16' }, playback: 'client' }, { stopOn: ['media.configured', 'session.updated'], timeoutMs: 3500, note: 'RTA: media.configure 48k' });
  await step('rta_media_configure_24k', { action: 'media.configure', profile: 'standard', output_audio: { format: 'pcm16', sample_rate: 24000 }, input_audio: { format: 'pcm16' }, playback: 'client' }, { stopOn: ['media.configured', 'session.updated'], timeoutMs: 3500, note: 'RTA: media.configure 24k（若前项有效则用于观察协商）' });
  await step('rta_media_output_configure', { action: 'media.output.configure', volume_db: -3, speed: 1.05, delivery_lead_ms: 50 }, { stopOn: ['media.output.configured', 'session.updated'], timeoutMs: 3500, note: 'RTA: media.output.configure{volume_db,speed,delivery_lead_ms}' });
  await step('official_media_mode_tagged', { action: 'media.mode', binary_protocol: 'tagged-v1' }, { stopOn: ['media.mode.changed', 'media.mode.updated', 'media.mode.configured', 'media.mode', 'session.updated'], timeoutMs: 2500, note: '官方示例动作 media.mode{tagged-v1}' });
  await step('official_media_mode_bogus', { action: 'media.mode', binary_protocol: 'bogus-v9' }, { stopOn: ['media.mode.changed', 'media.mode.updated', 'media.mode.configured', 'media.mode', 'session.updated'], timeoutMs: 2500, note: '反例：media.mode 非法值，看是否校验' });
  await step('official_ping', { action: 'ping', timestamp: Date.now() }, { stopOn: ['pong'], timeoutMs: 2500, note: '官方示例中继的 ping 字段；上游是否回 pong' });

  // --- instructions length boundary ---
  for (const len of [15999, 16000, 16001]) {
    const content = 'a'.repeat(len);
    const s = await step(`instructions_ascii_${len}`, { action: 'session.update', session: { instructions: content } }, { payloadInfo: { field: 'instructions', encoding: 'ascii a', chars: len, utf8Bytes: Buffer.byteLength(content) }, note: 'instructions ASCII 边界' });
    if (len === 16001 && s.result === 'accepted') {
      for (const extra of [20000, 32000, 64000]) {
        const c2 = 'a'.repeat(extra);
        const s2 = await step(`instructions_ascii_${extra}`, { action: 'session.update', session: { instructions: c2 } }, { payloadInfo: { field: 'instructions', encoding: 'ascii a', chars: extra, utf8Bytes: Buffer.byteLength(c2) }, note: 'instructions 超过16000仍被接受时继续上探' });
        if (s2.result !== 'accepted') break;
      }
    }
  }
  for (const len of [16000, 16001]) {
    const content = '啊'.repeat(len);
    await step(`instructions_cjk_${len}`, { action: 'session.update', session: { instructions: content } }, { payloadInfo: { field: 'instructions', encoding: 'CJK 啊 (3 UTF-8 bytes)', chars: len, utf8Bytes: Buffer.byteLength(content), utf16Units: content.length }, note: 'instructions 中文：区分“字符数”与“UTF-8 字节数”上限' });
  }
  // restore a short valid instruction between boundary groups
  await step('instructions_reset_short', { action: 'session.update', session: { instructions: '请用简洁的中文回答。' } }, { note: '边界后重置为短 instructions' });

  // --- tools count boundary ---
  const makeTools = (n) => Array.from({ length: n }, (_, i) => ({ type: 'function', name: `probe_tool_${i}`, description: `probe tool ${i}`, parameters: { type: 'object', properties: { text: { type: 'string' } } } }));
  for (const n of [32, 33]) {
    const tools = makeTools(n);
    const s = await step(`tools_count_${n}`, { action: 'session.update', session: { tools } }, { payloadInfo: { field: 'tools', count: n, approxJsonBytes: Buffer.byteLength(JSON.stringify(tools)) }, note: 'tools 数量：32 vs 33' });
    if (n === 33 && s.result === 'accepted') {
      for (const more of [64, 128, 256]) {
        const t2 = makeTools(more);
        const s2 = await step(`tools_count_${more}`, { action: 'session.update', session: { tools: t2 } }, { payloadInfo: { field: 'tools', count: more, approxJsonBytes: Buffer.byteLength(JSON.stringify(t2)) }, note: 'tools 33 仍接受时继续上探' });
        if (s2.result !== 'accepted') break;
      }
    }
  }
  // reset tools to empty and check
  await step('tools_count_0', { action: 'session.update', session: { tools: [] } }, { payloadInfo: { field: 'tools', count: 0 }, note: '清空 tools' });
} catch (e) {
  out.fatal = { message: e.message, httpStatus: e.httpStatus ?? null };
  console.log('FATAL', JSON.stringify(out.fatal));
}
if (client) {
  try { out.finalCloseAck = await closeSession(client, { timeoutMs: 5000 }); console.log('final session.closed:', JSON.stringify(out.finalCloseAck)); } catch (e) { out.finalCloseError = e.message; }
  out.finalCloseInfo = client.closeInfo;
}
out.endedAt = nowIso();
out.artifact = saveArtifact('p2-session-update', out);
console.log('saved', out.artifact);
process.exit(0);
