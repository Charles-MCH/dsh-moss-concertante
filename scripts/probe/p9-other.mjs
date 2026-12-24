// P9 — optional fields not present in the official SDK API: session.instructions.append without a delegation, session.update.knowledge, unknown action baseline.
import { randomUUID } from 'node:crypto';
import { ProbeClient, attach, closeSession, connectWithRetry, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, summarizeOutbound } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P9', title: '其它字段（instructions.append / knowledge / 未知动作）', sdkVersion: SDK_VERSION, startedAt: nowIso(), steps: [] };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const c = new ProbeClient('P9-other');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function observe(id, frame, timeoutMs = 3000, note = '') {
  const frames = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    frames.push({ ms: item.ms, t: item.t, action: item.frame.action ?? null, frame: redact(item.frame, cfg.apiKey) });
  });
  const sentMs = c.elapsed();
  c.sendJson(frame, `P9:${id}`);
  const end = c.elapsed() + timeoutMs;
  while (c.elapsed() < end && !closed) await sleep(30);
  off();
  const rec = { id, note, sentAt: nowIso(), sentMs, elapsedMs: c.elapsed() - sentMs, sent: summarizeOutbound(frame), received: frames, closed: closed ?? undefined };
  out.steps.push(rec);
  console.log(`[${id}] in: ${frames.map((f) => f.action + (f.frame?.data?.error?.code ? `(${f.frame.data.error.code})` : '')).join(',') || '∅'}${closed ? ` CLOSED ${closed.code} ${closed.reason}` : ''}`);
  return rec;
}

try {
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'session', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');

  // instructions.append without any delegation context.
  await observe('instructions_append_no_delegation', { action: 'session.instructions.append', event_id: randomUUID(), content: '补充规则：回答更简短。', status: 'in_progress' }, 3000, '不带 delegation_id 的 instructions.append（public-fields 要求 delegation_id）');
  await observe('instructions_append_unknown_delegation', { action: 'session.instructions.append', event_id: randomUUID(), delegation_id: `dlg_unknown_${randomUUID().slice(0, 8)}`, content: '补充规则：回答更简短。', status: 'in_progress' }, 3000, '带不存在的 delegation_id 的 instructions.append');
  await observe('unknown_action_baseline', { action: 'm0.probe.unknown_action', foo: 'bar' }, 2500, '反例：未知 action 的错误码基线');

  // knowledge field in session.update with plausible shapes (schema not documented in the official SDK).
  await observe('session_update_knowledge_empty_array', { action: 'session.update', session: { knowledge: [] } }, 3000, 'knowledge: [] 空数组');
  await observe('session_update_knowledge_string', { action: 'session.update', session: { knowledge: '产品知识：本产品名为青松。' } }, 3000, 'knowledge: 字符串');
  await observe('session_update_knowledge_object', { action: 'session.update', session: { knowledge: { items: [{ title: '产品名', content: '本产品名为青松。' }] } } }, 3000, 'knowledge: 对象');
  await observe('session_update_instructions_empty', { action: 'session.update', session: { instructions: '' } }, 3000, 'instructions 空字符串（对照：SDK/relay 是否允许）');
  await observe('session_update_instructions_whitespace', { action: 'session.update', session: { instructions: '   ' } }, 3000, 'instructions 纯空白');

  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: redact(e.frame.data ?? null, cfg.apiKey) }));
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
} catch (e) {
  out.error = { message: e.message, httpStatus: e.httpStatus ?? null };
  console.log('P9 ERROR', e.message);
  c.terminate();
}
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p9-other', out);
console.log('saved', out.artifact);
process.exit(0);
