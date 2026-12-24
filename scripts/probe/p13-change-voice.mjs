// P13 — `change_voice` with a REAL voice from the account's voice list.
// Goal: confirm (a) the accepted identifier (list id vs display name), (b) the exact success frame
// shape and whether it echoes the requested voice / under which field, (c) the error shape for
// rejected voices, so the Host can implement configure({voiceId}) without guessing.
// Single connection, sequential requests, API key read from repo-root .env at runtime and redacted.
import { ProbeClient, attach, closeSession, connectWithRetry, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, summarizeOutbound } from './lib.mjs';

const cfg = getConfig();
const VOICES_URL = process.env.MOSS_VOICES_URL || 'https://api.mosi.cn/v1/audio/voices';
const out = { probe: 'P13', title: 'change_voice 有效音色：接受的标识、成功帧形状与回显字段', sdkVersion: SDK_VERSION, startedAt: nowIso(), voices: null, steps: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const c = new ProbeClient('P13-change-voice');

/** Fetch the account voice list (GET /v1/audio/voices), retrying 429/5xx with backoff. Key only in header. */
async function fetchVoices() {
  const attempts = [];
  const delays = [3000, 6000, 12000, 20000];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const startedAt = nowIso();
    let response;
    try {
      response = await fetch(`${VOICES_URL}?limit=50`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: 'application/json' },
      });
    } catch (e) {
      attempts.push({ attempt, startedAt, ok: false, error: String(e?.message ?? e) });
      if (attempt >= delays.length) return { ok: false, attempts };
      await sleep(delays[attempt]);
      continue;
    }
    const text = await response.text().catch(() => '');
    let body = null;
    try { body = JSON.parse(text); } catch { /* keep raw preview */ }
    attempts.push({ attempt, startedAt, status: response.status, ok: response.ok, bytes: Buffer.byteLength(text, 'utf8') });
    if (response.ok) return { ok: true, status: response.status, body, attempts };
    if ((response.status === 429 || response.status >= 500) && attempt < delays.length) {
      await sleep(delays[attempt]);
      continue;
    }
    return { ok: false, status: response.status, bodyPreview: text.slice(0, 300), attempts };
  }
  return { ok: false, attempts };
}

function pickVoices(body) {
  const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body?.voices) ? body.voices : Array.isArray(body?.items) ? body.items : [];
  const list = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.length > 0) { list.push({ id: entry, name: entry }); continue; }
    if (!entry || typeof entry !== 'object') continue;
    const id = entry.id ?? entry.voice_id ?? entry.voiceId ?? entry.name;
    if (typeof id !== 'string' || id.length === 0) continue;
    const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : (typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : id);
    list.push({ id, name });
  }
  return list;
}

/** Record every inbound frame for timeoutMs after sending one JSON frame (same pattern as P9). */
async function observe(id, frame, timeoutMs = 3500, note = '') {
  const frames = []; let closed = null;
  const off = c.onFrame((item) => {
    if (item._close) { closed = { code: item.code, reason: item.reason, ms: item.ms }; return; }
    if (item._binary) return;
    frames.push({ ms: item.ms, t: item.t, action: item.frame.action ?? item.frame.type ?? null, frame: redact(item.frame, cfg.apiKey) });
  });
  const sentMs = c.elapsed();
  c.sendJson(frame, `P13:${id}`);
  const end = c.elapsed() + timeoutMs;
  while (c.elapsed() < end && !closed) await sleep(30);
  off();
  const rec = { id, note, sentAt: nowIso(), sentMs, elapsedMs: c.elapsed() - sentMs, sent: summarizeOutbound(frame), received: frames, closed: closed ?? undefined };
  out.steps.push(rec);
  const brief = frames.map((f) => `${f.action}${f.frame?.data?.error?.code ? `(${f.frame.data.error.code})` : ''}`).join(', ') || '∅';
  console.log(`[${id}] ${frames.length} frame(s): ${brief}${closed ? ` CLOSED ${closed.code} ${closed.reason}` : ''}`);
  return rec;
}

let chosen = null;
try {
  console.log('fetching voice list ...');
  const voicesRes = await fetchVoices();
  const list = voicesRes.ok ? pickVoices(voicesRes.body) : [];
  out.voices = {
    url: VOICES_URL,
    ok: voicesRes.ok,
    status: voicesRes.status ?? null,
    attempts: voicesRes.attempts,
    bodyPreview: voicesRes.bodyPreview ?? undefined,
    rawShapeKeys: voicesRes.ok && voicesRes.body && typeof voicesRes.body === 'object' ? Object.keys(voicesRes.body) : undefined,
    raw: voicesRes.ok ? redact(voicesRes.body, cfg.apiKey) : undefined,
    count: list.length,
    entries: list.slice(0, 20),
  };
  console.log(`voice list: ok=${voicesRes.ok} status=${voicesRes.status ?? 'n/a'} count=${list.length}`);
  if (list.length === 0) throw new Error('NO_VOICE_AVAILABLE: voice list is empty or unavailable');

  // Prefer a voice whose id differs from its name so "id vs name" is a real comparison.
  chosen = list.find((v) => v.id !== v.name) ?? list[0];
  out.chosen = chosen;
  console.log(`chosen voice: id=${JSON.stringify(chosen.id)} name=${JSON.stringify(chosen.name)} distinct=${chosen.id !== chosen.name}`);

  await connectWithRetry(c, {}, { delays: [5000, 10000, 15000, 20000, 30000], log: (x) => console.log('connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  console.log('attached session', a.frame?.data?.session_id);

  // 1) The real candidate: send the list id as voice_name.
  await observe('change_voice_by_id', { action: 'change_voice', voice_name: chosen.id }, 4000, `voice_name = 列表 id (${chosen.id})`);

  // 2) If the list exposes a different display name, try it too.
  if (chosen.name !== chosen.id) {
    await observe('change_voice_by_name', { action: 'change_voice', voice_name: chosen.name }, 4000, `voice_name = 列表 name (${chosen.name})`);
  }

  // 3) Control: an unknown voice must still be rejected (error shape baseline).
  await observe('change_voice_unknown', { action: 'change_voice', voice_name: `m0_probe_unknown_${Date.now()}` }, 3500, '反例：未知音色名');

  // 4) After a successful change, does a plain session.update still work / does re-sending the same voice succeed?
  await observe('change_voice_by_id_again', { action: 'change_voice', voice_name: chosen.id }, 3500, '重复发送同一有效 id（幂等/状态确认）');

  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? null, data: redact(e.frame.data ?? null, cfg.apiKey) }));
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
} catch (e) {
  out.error = { message: String(e?.message ?? e), httpStatus: e?.httpStatus ?? null };
  console.log('P13 ERROR', e?.message ?? e);
  c.terminate();
}

// Machine-readable conclusion: which request produced which reply shape.
function stepById(id) { return out.steps.find((s) => s.id === id); }
function summarizeStep(s) {
  if (!s) return null;
  const actions = s.received.map((f) => f.action);
  const first = s.received[0] ?? null;
  const d = first?.frame?.data && typeof first.frame.data === 'object' ? first.frame.data : null;
  return {
    sent: s.sent, receivedActions: actions, firstAction: first?.action ?? null,
    firstFrame: first?.frame ?? null, elapsedMs: s.elapsedMs,
    echoFields: d ? Object.keys(d) : [],
    echoedVoiceValues: d ? Object.fromEntries(Object.entries(d).filter(([k, v]) => /voice/i.test(k) || (v && typeof v === 'object' && /voice/i.test(JSON.stringify(Object.keys(v)))))) : {},
  };
}
out.conclusion = {
  chosen,
  byId: summarizeStep(stepById('change_voice_by_id')),
  byName: summarizeStep(stepById('change_voice_by_name')),
  unknown: summarizeStep(stepById('change_voice_unknown')),
};
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p13-change-voice', out);
console.log('saved', out.artifact);
console.log('P13_SUMMARY ' + JSON.stringify(out.conclusion));
process.exit(0);
