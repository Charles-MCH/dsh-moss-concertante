// P15 — `media.output.configure`: real behaviour, legal ranges, cumulative semantics, combined
// requests and reconnect persistence. Corrects the M0/P2 misjudgement: P2 packaged
// {volume_db:-3, speed:1.05, delivery_lead_ms:50} and got invalid_public_request; the action
// itself is supported and the whole request was rejected because delivery_lead_ms=50 is below
// the lower bound.
//
// Method: one raw WS connection, sequential requests (account concurrency limit = 1, so never
// overlap). API key is read at runtime from repo-root .env by lib.mjs; every saved frame/console
// line is redacted. Each request is an independent step: sent fields + full reply frames + latency.
// If the server closes the socket mid-run, the probe reconnects, redoes media.configure and
// continues. The reconnect-persistence section (E) deliberately reattaches with the ORIGINAL
// session_id after (1) abrupt terminate + immediate reconnect, (2) abrupt terminate + 10s wait,
// (3) graceful session.close, and checks whether the three output fields survive or revert.
//
// Run: node scripts/probe/p15-media-output-configure.mjs   (about 1-2 minutes)
import WebSocket from 'ws';
import {
  ProbeClient,
  attach,
  closeSession,
  connectWithRetry,
  saveArtifact,
  nowIso,
  SDK_VERSION,
  getConfig,
  redact,
  summarizeOutbound,
} from './lib.mjs';

const cfg = getConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MEDIA_CONFIGURE = {
  action: 'media.configure',
  profile: 'standard',
  output_audio: { format: 'pcm16', sample_rate: 48000 },
  input_audio: { format: 'pcm16' },
  playback: 'client',
};
const ECHO_KEYS = ['volume_db', 'speed', 'delivery_lead_ms'];
const IGNORED_ACTIONS = new Set(['pong', 'session.paused', 'session.resumed']);
const CONNECT_DELAYS = [3000, 6000, 10000, 15000, 20000, 30000, 30000];
const SEARCH_DECIMALS = 4;

const out = {
  probe: 'P15',
  title: 'media.output.configure 真实行为、字段合法范围、累计语义、组合发送与重连持久性',
  sdkVersion: SDK_VERSION,
  startedAt: nowIso(),
  modelRequested: cfg.model,
  notes: [],
  connections: [],
  steps: [],
  boundaries: {},
  cumulative: null,
  combined: null,
  reconnect: {},
  freshSessionDefaults: null,
  summary: null,
};
const probes = { delivery_lead_ms: new Map(), speed: new Map(), volume_db: new Map() };
let c = null;
let mediaConfigured = false;
let connSeq = 0;
const startedEpoch = Date.now();

function live() {
  return !!(c && c.ws && c.ws.readyState === WebSocket.OPEN);
}

function isReplyFrame(f) {
  if (!f || typeof f !== 'object') return false;
  if (f.action === 'error') return true;
  if (typeof f.action !== 'string') return false;
  return !IGNORED_ACTIONS.has(f.action);
}

/** Recursively collect the three output-setting numbers echoed anywhere under data. */
function findEcho(data) {
  const res = {};
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    for (const [k, v] of Object.entries(o)) {
      if (ECHO_KEYS.includes(k) && typeof v === 'number') res[k] = v;
      else if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(data, 0);
  return res;
}

function errorOf(frame) {
  const d = frame?.data;
  if (d && typeof d.error === 'object' && d.error !== null) {
    return { code: d.error.code ?? null, message: d.error.message ?? null };
  }
  if (typeof d?.error === 'string' && d.error) return { code: d.error, message: null };
  return { code: d?.code ?? null, message: d?.message ?? null };
}

function isValidationError(rec) {
  if (rec.status !== 'rejected') return false;
  const code = String(rec.error?.code ?? '');
  return !/rate|throttle|too_many|busy|overload/i.test(code);
}

function brief(rec) {
  return {
    id: rec.id,
    status: rec.status,
    firstReplyMs: rec.firstReplyMs ?? null,
    elapsedMs: rec.elapsedMs,
    replyAction: rec.replyAction ?? null,
    echo: rec.echo ?? null,
    error: rec.error ?? null,
    sent: rec.sent,
  };
}

function valueTag(v) {
  return String(v).replace('-', 'neg').replace('.', 'p');
}

function norm(v) {
  return Number(Number(v).toFixed(SEARCH_DECIMALS));
}

function sortedEntries(field) {
  return [...probes[field].entries()]
    .filter(([, s]) => s === 'accepted' || s === 'rejected')
    .sort((a, b) => a[0] - b[0]);
}

async function attachObserved(cl, attachFrame, timeoutMs = 15000, settleMs = 250) {
  const mark = cl.events.length;
  const a = await attach(cl, attachFrame, timeoutMs);
  await sleep(settleMs);
  const events = cl.events.slice(mark).map((e) => ({
    ms: e.ms,
    t: e.t,
    action: e.frame.action ?? e.frame.type ?? null,
    frame: redact(e.frame, cfg.apiKey),
  }));
  return { result: a.frame ? redact(a.frame, cfg.apiKey) : redact(a, cfg.apiKey), events, raw: a };
}

async function openConnection(label, attachFrame, { sinceEpochMs = null, delays = CONNECT_DELAYS } = {}) {
  connSeq++;
  const cl = new ProbeClient(`P15-${label}`);
  const rec = { seq: connSeq, label, startedAt: nowIso(), connectAttempts: [], timeline: cl.timeline };
  out.connections.push(rec);
  await connectWithRetry(cl, {}, {
    delays,
    log: (x) => {
      const stamped = { ...x, atMsAfterRef: sinceEpochMs ? Date.now() - sinceEpochMs : null };
      rec.connectAttempts.push(stamped);
      console.log(`  [conn ${connSeq}] connect`, JSON.stringify(stamped));
    },
  });
  rec.connectedAt = nowIso();
  if (sinceEpochMs) rec.connectAtMsAfterRef = Date.now() - sinceEpochMs;
  const obs = await attachObserved(cl, attachFrame);
  if (sinceEpochMs) rec.attachAtMsAfterRef = Date.now() - sinceEpochMs;
  rec.attachSent = { action: 'attach_session', ...attachFrame };
  rec.attachResult = obs.result;
  rec.attachFollowup = obs.events;
  rec.attachLatencyMs = obs.raw?.ms ?? null;
  rec.sessionId = obs.result?.data?.session_id ?? null;
  rec.attachOk = obs.result?.action === 'session_attached';
  console.log(`  [conn ${connSeq}] ${rec.attachOk ? 'attached' : 'ATTACH FAILED'} session=${rec.sessionId}${sinceEpochMs ? ` (+${rec.attachAtMsAfterRef}ms after ref)` : ''}`);
  if (!rec.attachOk) {
    try { cl.terminate(); } catch { /* ignore */ }
    throw new Error(`attach failed on conn ${connSeq}: ${JSON.stringify(obs.result).slice(0, 300)}`);
  }
  return { cl, rec };
}

/**
 * Send one JSON control frame and record every inbound frame until the first reply
 * (error or any non-ignored action), then settle briefly for trailing frames.
 */
async function probe(id, frame, { group = '', note = '', timeoutMs = 3000, settleMs = 80 } = {}) {
  if (!live()) throw new Error(`socket not open before step ${id}`);
  const client = c;
  const frames = [];
  let closed = null;
  const off = client.onFrame((item) => {
    if (item._close) {
      closed = { code: item.code, reason: item.reason, ms: item.ms, t: item.t };
      return;
    }
    if (item._binary) return;
    const red = redact(item.frame, cfg.apiKey);
    frames.push({ ms: item.ms, t: item.t, action: red?.action ?? red?.type ?? null, frame: red });
  });
  const sentAt = nowIso();
  const sentMs = client.elapsed();
  client.sendJson(frame, `P15:${id}`);
  const started = Date.now();
  const hasReply = () => frames.some((x) => isReplyFrame(x.frame));
  while (Date.now() - started < timeoutMs && !closed && !hasReply()) await sleep(10);
  if (!closed && hasReply() && settleMs > 0) await sleep(settleMs);
  off();
  const elapsedMs = client.elapsed() - sentMs;
  const firstReply = frames.find((x) => isReplyFrame(x.frame)) ?? null;
  const errorFrame = frames.find((x) => x.action === 'error' || (x.action === 'session.updated' && x.frame?.data?.error)) ?? null;
  const okFrame = frames.find((x) => x.action !== 'error' && isReplyFrame(x.frame) && !(x.action === 'session.updated' && x.frame?.data?.error)) ?? null;
  let status;
  if (errorFrame) status = 'rejected';
  else if (okFrame) status = 'accepted';
  else if (closed) status = 'closed';
  else status = 'timeout';
  const rec = {
    id,
    group,
    note,
    sentAt,
    sentMs,
    elapsedMs,
    firstReplyMs: firstReply && firstReply.ms >= sentMs ? firstReply.ms - sentMs : null,
    status,
    sent: summarizeOutbound(frame),
    received: frames,
  };
  if (closed) rec.closed = closed;
  if (errorFrame) rec.error = errorOf(errorFrame.frame);
  if (okFrame) {
    rec.replyAction = okFrame.action;
    rec.replyData = okFrame.frame?.data ?? null;
    rec.echo = findEcho(okFrame.frame?.data);
  }
  out.steps.push(rec);
  if (closed) mediaConfigured = false;
  console.log(`[${id}] ${status} reply=${rec.firstReplyMs ?? '-'}ms${okFrame ? ` -> ${okFrame.action} ${JSON.stringify(rec.echo ?? {})}` : ''}${errorFrame ? ` -> error ${rec.error?.code ?? '?'}` : ''}${closed ? ` CLOSED ${closed.code} ${closed.reason}` : ''}`);
  return rec;
}

async function ensureReady(reason = 'resume') {
  if (!live()) {
    const { cl, rec } = await openConnection('P15-main-reconnect', { memory_scope: 'user', delegation: { type: 'client' } });
    rec.role = 'reconnect';
    rec.reason = reason;
    c = cl;
    mediaConfigured = false;
  }
  if (!mediaConfigured) {
    const conf = await probe(`pre_media_configure__${reason}__${out.steps.length}`, MEDIA_CONFIGURE, {
      group: 'precondition',
      timeoutMs: 4000,
      note: `重新建连后恢复到 media.configured（${reason}）`,
    });
    if (conf.status !== 'accepted' || conf.replyAction !== 'media.configured') {
      throw new Error(`media.configure failed while ensuring readiness (${reason}): ${conf.status} ${conf.error?.code ?? ''}`);
    }
    mediaConfigured = true;
    out.preconditions = out.preconditions || {};
    out.preconditions.lastConfigured = { stepId: conf.id, replyAction: conf.replyAction, echo: conf.echo ?? null };
  }
  return c;
}

/** One single-field media.output.configure probe used by the boundary search (reconnects+retries). */
async function probeField(field, value, tag, attempt = 0) {
  await ensureReady(`before_${field}_${value}`);
  const id = `B_${field}_${valueTag(value)}${tag ? `_${tag}` : ''}${attempt ? `_r${attempt}` : ''}`;
  const rec = await probe(id, { action: 'media.output.configure', [field]: value }, {
    group: 'B',
    note: `${field}=${value}（单字段）${attempt ? ` 第 ${attempt} 次重试` : ''}`,
  });
  const transient = rec.status === 'closed' || rec.status === 'timeout' || (rec.status === 'rejected' && !isValidationError(rec));
  if (transient && attempt < 3) {
    if (rec.status === 'rejected') console.log(`  [${id}] non-validation error ${rec.error?.code}; backing off and retrying`);
    await sleep(rec.status === 'rejected' ? 1500 * (attempt + 1) : 300);
    await ensureReady(`retry_${field}_${value}`);
    return probeField(field, value, tag, attempt + 1);
  }
  return rec;
}

async function testValue(field, rawValue, tag) {
  const value = norm(rawValue);
  const cached = probes[field].get(value);
  if (cached === 'accepted' || cached === 'rejected') return cached;
  const rec = await probeField(field, value, tag);
  const status = rec.status === 'accepted' ? 'accepted' : rec.status === 'rejected' ? 'rejected' : 'inconclusive';
  probes[field].set(value, status);
  return status;
}

/** Grid bisection between one accepted and one rejected point; returns the closest accepted/rejected grid points. */
async function bisect(field, acceptedVal, rejectedVal, tag) {
  const scale = 10 ** SEARCH_DECIMALS;
  let a = Math.round(acceptedVal * scale);
  let r = Math.round(rejectedVal * scale);
  let iterations = 0;
  while (Math.abs(a - r) > 1 && iterations < 80) {
    const mid = Math.floor((a + r) / 2);
    if (mid === a || mid === r) break;
    const status = await testValue(field, mid / scale, tag);
    iterations++;
    if (status === 'accepted') a = mid;
    else if (status === 'rejected') r = mid;
    else break;
  }
  return { accepted: a / scale, rejected: r / scale, iterations };
}

function nextLowerCandidate(x) {
  if (x > 1) return Math.floor(x / 2);
  if (x > 0) return x / 2;
  if (x === 0) return -1;
  return x * 2;
}

function nextUpperCandidate(x) {
  if (x > 0) return x * 2;
  if (x === 0) return 1;
  return x / 2;
}

async function findLower(field, tag) {
  const acc = sortedEntries(field).filter(([, s]) => s === 'accepted').map(([v]) => v);
  if (!acc.length) return { found: false, reason: 'no accepted value probed' };
  let minAcc = acc[0];
  let rejectedBelow = sortedEntries(field).filter(([v, s]) => s === 'rejected' && v < minAcc).map(([v]) => v);
  const extension = [];
  if (!rejectedBelow.length) {
    let x = minAcc;
    let prev = null;
    for (let i = 0; i < 12; i++) {
      x = norm(nextLowerCandidate(x));
      if (!Number.isFinite(x) || x < -1e7 || x === prev) break;
      prev = x;
      const s = await testValue(field, x, `${tag}_extend`);
      extension.push({ value: x, status: s });
      if (s === 'rejected') { rejectedBelow.push(x); break; }
      if (s === 'accepted') minAcc = Math.min(minAcc, x);
      if (s === 'inconclusive') break;
    }
  }
  if (!rejectedBelow.length) {
    return { minVerifiedAccepted: minAcc, maxRejectedBelow: null, extension, note: '扩展下探后仍未遇到拒绝点' };
  }
  const lowRej = Math.max(...rejectedBelow);
  const res = await bisect(field, minAcc, lowRej, `${tag}_bisect`);
  return { minAccepted: res.accepted, maxRejectedBelow: res.rejected, iterations: res.iterations, extension };
}

async function findUpper(field, tag) {
  const acc = sortedEntries(field).filter(([, s]) => s === 'accepted').map(([v]) => v);
  if (!acc.length) return { found: false, reason: 'no accepted value probed' };
  let maxAcc = acc[acc.length - 1];
  let rejectedAbove = sortedEntries(field).filter(([v, s]) => s === 'rejected' && v > maxAcc).map(([v]) => v);
  const extension = [];
  if (!rejectedAbove.length) {
    let x = maxAcc;
    let prev = null;
    for (let i = 0; i < 12; i++) {
      x = norm(nextUpperCandidate(x));
      if (!Number.isFinite(x) || x > 1e8 || x === prev) break;
      prev = x;
      const s = await testValue(field, x, `${tag}_extend`);
      extension.push({ value: x, status: s });
      if (s === 'rejected') { rejectedAbove.push(x); break; }
      if (s === 'accepted') maxAcc = Math.max(maxAcc, x);
      if (s === 'inconclusive') break;
    }
  }
  if (!rejectedAbove.length) {
    return { maxVerifiedAccepted: maxAcc, minRejectedAbove: null, extension, note: '扩展上探后仍未遇到拒绝点' };
  }
  const hiRej = Math.min(...rejectedAbove);
  const res = await bisect(field, maxAcc, hiRej, `${tag}_bisect`);
  return { maxAccepted: res.accepted, minRejectedAbove: res.rejected, iterations: res.iterations, extension };
}

async function analyzeField(field) {
  const lower = await findLower(field, 'lower');
  const upper = await findUpper(field, 'upper');
  const tested = sortedEntries(field).map(([value, status]) => ({ value, status }));
  const fractionalAccepted = tested.filter((t) => t.status === 'accepted' && !Number.isInteger(t.value));
  const fractionalRejected = tested.filter((t) => t.status === 'rejected' && !Number.isInteger(t.value));
  const result = {
    decimals: SEARCH_DECIMALS,
    lower,
    upper,
    fractionalAcceptedCount: fractionalAccepted.length,
    fractionalAcceptedExamples: fractionalAccepted.slice(0, 8).map((t) => t.value),
    fractionalRejectedCount: fractionalRejected.length,
    fractionalRejectedExamples: fractionalRejected.slice(0, 8).map((t) => t.value),
    tested,
  };
  out.boundaries[field] = result;
  console.log(`[B ${field}] lower=${JSON.stringify(lower)} upper=${JSON.stringify(upper)} tested=${tested.length} fracAcc=${fractionalAccepted.length} fracRej=${fractionalRejected.length}`);
  return result;
}

/** media.output.configure with a few fields, auto-reconnecting only when the transport dropped. */
async function outputConfigure(id, fields, { group = '', note = '', timeoutMs = 3000, maxRetries = 2 } = {}) {
  let rec = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await ensureReady(`before_${id}`);
    rec = await probe(attempt === 0 ? id : `${id}_r${attempt}`, { action: 'media.output.configure', ...fields }, {
      group,
      note: attempt === 0 ? note : `${note}（重试 ${attempt}）`,
      timeoutMs,
    });
    if (rec.status !== 'closed' && rec.status !== 'timeout') break;
    await ensureReady(`after_${id}`);
  }
  return rec;
}

async function closeGracefully(client) {
  let ack = null;
  try {
    ack = await closeSession(client, { timeoutMs: 5000 });
  } catch (e) {
    ack = { error: String(e?.message ?? e) };
  }
  await sleep(100);
  return { ack: redact(ack, cfg.apiKey), closeInfo: client.closeInfo };
}

function pickDistinct(field, prefs, exclude = []) {
  const ok = (v) => probes[field].get(norm(v)) === 'accepted' && !exclude.some((e) => e !== null && e !== undefined && Math.abs(e - v) < 1e-9);
  for (const v of prefs) if (ok(v)) return norm(v);
  for (const [v, s] of sortedEntries(field)) if (s === 'accepted' && !exclude.some((e) => e !== null && e !== undefined && Math.abs(e - v) < 1e-9)) return v;
  return null;
}

let S = null;

try {
  // ---------------------------------------------------------------- preconditions + A
  const first = await openConnection('P15-main', { memory_scope: 'user', delegation: { type: 'client' } });
  c = first.cl;
  S = first.rec.sessionId;
  out.sessionId = S;
  mediaConfigured = false;

  // A3: attach is done; media.configure has NOT been sent yet -> is media.output.configure rejected?
  const a3 = await probe('A3_pre_media_configured', { action: 'media.output.configure', delivery_lead_ms: 2000 }, {
    group: 'A',
    note: 'attach 后、media.configure/media.configured 之前立即发送 delivery_lead_ms=2000',
  });
  out.preConfiguredTiming = brief(a3);

  const mc = await probe('pre_media_configure', MEDIA_CONFIGURE, {
    group: 'precondition',
    timeoutMs: 4000,
    note: 'attach 后发 media.configure：output pcm16 48000，input pcm16，playback client',
  });
  out.preconditions = { sent: summarizeOutbound(MEDIA_CONFIGURE), mediaConfigure: brief(mc) };
  if (mc.status !== 'accepted' || mc.replyAction !== 'media.configured') {
    throw new Error(`media.configure precondition failed: ${mc.status} ${mc.error?.code ?? ''} reply=${mc.replyAction ?? ''}`);
  }
  mediaConfigured = true;
  out.mediaConfiguredData = mc.replyData;

  // A1: existence + shape with the single field delivery_lead_ms=2000.
  const a1 = await probe('A1_delivery_lead_ms_2000', { action: 'media.output.configure', delivery_lead_ms: 2000 }, {
    group: 'A',
    note: '存在性与形状：只发 delivery_lead_ms=2000，记录成功回包 action 与 data',
  });
  if (a1.status === 'accepted') probes.delivery_lead_ms.set(2000, 'accepted');
  out.a1 = brief(a1);
  out.replyActionName = a1.replyAction ?? null;
  out.defaultsFromA1 = { ...(a1.echo ?? {}) };

  // A2: empty object and unknown-field-only.
  await probe('A2_empty_object', { action: 'media.output.configure' }, {
    group: 'A',
    note: '空对象（只有 action）：验证“至少带一项”',
  });
  await probe('A2_unknown_field_only', { action: 'media.output.configure', unknown_field_probe: 123 }, {
    group: 'A',
    note: '只带未知字段 unknown_field_probe=123',
  });
  await probe('A2_unknown_plus_valid', { action: 'media.output.configure', volume_db: -3, unknown_field_probe: 123 }, {
    group: 'A',
    note: '附加：合法字段 + 未知字段同发，验证是否严格校验未知字段',
  });

  // ---------------------------------------------------------------- B: boundary search
  const B_LISTS = {
    delivery_lead_ms: [50, 299, 300, 301, 1000, 2000, 5000, 10000, 30000, 60000],
    speed: [0.1, 0.25, 0.5, 0.9, 1, 1.05, 1.5, 2, 3, 4, 5],
    volume_db: [0, -3, -6, -12, -20, -40, -60, -80, 3, 6, 12],
  };
  for (const [field, values] of Object.entries(B_LISTS)) {
    for (const v of values) await testValue(field, v, 'sample');
  }
  // Does the service accept non-integer values inside the (initial) accepted range?
  for (const field of ['delivery_lead_ms', 'volume_db', 'speed']) {
    const acc = sortedEntries(field).filter(([, s]) => s === 'accepted').map(([v]) => v);
    if (acc.length < 2) continue;
    const min = acc[0];
    const max = acc[acc.length - 1];
    const candidates = [];
    if (max - min >= 0.5) candidates.push(norm(min + 0.5));
    const midFrac = norm(Math.floor((min + max) / 2) + 0.5);
    if (midFrac > min && midFrac < max) candidates.push(midFrac);
    for (const v of [...new Set(candidates)]) {
      if (v > min && v < max) await testValue(field, v, 'fractioncap');
    }
  }
  for (const field of ['delivery_lead_ms', 'speed', 'volume_db']) await analyzeField(field);

  // ---------------------------------------------------------------- C: cumulative semantics
  const chosen = {};
  const c1 = await outputConfigure('C1_speed_1.2', { speed: 1.2 }, { group: 'C', note: '累计语义第 1 步：只发 speed=1.2' });
  if (c1.status === 'accepted') chosen.speed = 1.2;
  else {
    const fb = pickDistinct('speed', [1.1, 1.05, 1.5, 0.9], [1]);
    if (fb === null) throw new Error('no accepted speed value to continue cumulative test');
    chosen.speed = fb;
    await outputConfigure('C1b_speed_fallback', { speed: fb }, { group: 'C', note: `speed=1.2 未被接受（${c1.error?.code ?? c1.status}），改用已接受值 ${fb}` });
  }
  const c2 = await outputConfigure('C2_volume_-3', { volume_db: -3 }, { group: 'C', note: '累计语义第 2 步：只发 volume_db=-3，检查 speed 是否仍在回包' });
  const c2echo = c2.echo ?? null;
  chosen.volume_db = -3;
  const c3 = await outputConfigure('C3_delivery_800', { delivery_lead_ms: 800 }, { group: 'C', note: '累计语义第 3 步：只发 delivery_lead_ms=800，检查三项是否都在回包' });
  const c3echo = c3.echo ?? null;
  if (c3.status === 'accepted') chosen.delivery_lead_ms = 800;
  out.cumulative = {
    chosenBefore: { ...chosen },
    step1: brief(c1),
    step2: brief(c2),
    step2EchoedPreviousSpeed: c2echo ? c2echo.speed === chosen.speed : null,
    step2EchoedNewVolume: c2echo ? c2echo.volume_db === -3 : null,
    step3: brief(c3),
    step3EchoAll: c3echo
      ? { speed: c3echo.speed === chosen.speed, volume_db: c3echo.volume_db === -3, delivery_lead_ms: c3echo.delivery_lead_ms === 800 }
      : null,
  };

  // ---------------------------------------------------------------- D: combined sends
  if (chosen.delivery_lead_ms === undefined) {
    const fb = pickDistinct('delivery_lead_ms', [800, 1000, 1500, 2000, 5000]);
    if (fb === null) throw new Error('no accepted delivery_lead_ms value to continue combined test');
    chosen.delivery_lead_ms = fb;
  }
  const legalCombo = { volume_db: -3, speed: chosen.speed, delivery_lead_ms: chosen.delivery_lead_ms };
  const d1 = await outputConfigure('D1_legal_combo', legalCombo, { group: 'D', note: `三项一起发（合法）：${JSON.stringify(legalCombo)}` });
  const d2 = await outputConfigure('D2_illegal_delivery_50', { ...legalCombo, delivery_lead_ms: 50 }, {
    group: 'D',
    note: '三项一起发，仅 delivery_lead_ms=50 越界：是否整体拒绝',
  });
  const d3 = await outputConfigure('D3_m0_exact_request', { volume_db: -3, speed: 1.05, delivery_lead_ms: 50 }, {
    group: 'D',
    note: '复现 M0/P2 原始打包请求 {volume_db:-3,speed:1.05,delivery_lead_ms:50}',
  });
  const d4 = await outputConfigure('D4_state_after_illegal', { speed: chosen.speed }, {
    group: 'D',
    note: '非法组合后再单发合法 speed，确认累计状态没有被部分修改',
  });
  out.combined = {
    legalCombo,
    legal: { ...brief(d1), echoMatchesRequest: d1.echo ? ECHO_KEYS.every((k) => d1.echo[k] === legalCombo[k]) : null },
    illegal: { ...brief(d2), wholeRequestRejected: d2.status === 'rejected' },
    m0Request: { sent: { volume_db: -3, speed: 1.05, delivery_lead_ms: 50 }, ...brief(d3) },
    stateAfterIllegal: { ...brief(d4), echo: d4.echo ?? null, unchanged: d4.echo ? ECHO_KEYS.every((k) => d4.echo[k] === legalCombo[k]) : null },
  };

  // ---------------------------------------------------------------- E: reconnect persistence
  const defaultVolume = out.defaultsFromA1.volume_db ?? null;
  const defaultSpeed = out.defaultsFromA1.speed ?? null;
  const E_V = pickDistinct('volume_db', [-12, -20, -6, -40, -3], [0, -3, defaultVolume]);
  const E_S = pickDistinct('speed', [1.5, 0.9, 1.05, 1.25, 1.2, 0.5], [1, chosen.speed, defaultSpeed]);
  const E_D = pickDistinct('delivery_lead_ms', [1000, 5000, 30000, 10000, 2000, 300, 301, 60000], [2000, chosen.delivery_lead_ms]);
  if (E_V === null || E_S === null || E_D === null) throw new Error(`cannot pick distinct accepted E values: ${JSON.stringify({ E_V, E_S, E_D })}`);
  const eValues = { volume_db: E_V, speed: E_S, delivery_lead_ms: E_D };
  out.reconnect.valuesBefore = eValues;
  const V2 = pickDistinct('volume_db', [-6, -3, -20, -40, -60], [E_V, 0, -3, defaultVolume]);
  const S2 = pickDistinct('speed', [1.05, 0.9, 1.2, 1.25, 0.5, 1.5, 2], [E_S, 1, chosen.speed, defaultSpeed]);
  const D2 = pickDistinct('delivery_lead_ms', [300, 301, 5000, 2000, 30000, 1000], [E_D, 2000, chosen.delivery_lead_ms]);
  if (V2 === null || S2 === null || D2 === null) throw new Error(`cannot pick distinct accepted single-field E values: ${JSON.stringify({ V2, S2, D2 })}`);
  out.reconnect.singleFieldOverrides = { volume_db: V2, speed: S2, delivery_lead_ms: D2 };

  async function runReconnectStage(stageId, { abrupt, waitMs, singleField, singleValue, t0 }) {
    const stage = { stageId, abrupt, waitMs, valuesBefore: { ...eValues }, singleField, singleValue };
    out.reconnect[stageId] = stage;
    if (!live()) throw new Error(`${stageId}: connection expected live before disconnect`);
    const old = c;
    if (abrupt) old.terminate();
    else stage.close = await closeGracefully(old);
    await sleep(300);
    stage.disconnectedAt = nowIso();
    stage.oldCloseInfo = old.closeInfo;
    mediaConfigured = false;
    if (waitMs > 0) {
      const remain = waitMs - (Date.now() - t0);
      if (remain > 0) await sleep(remain);
    }
    const { cl, rec } = await openConnection(`P15-${stageId}`, { session_id: S, memory_scope: 'user', delegation: { type: 'client' } }, { sinceEpochMs: t0, delays: [1500, 3000, 6000, 10000, 15000, 20000, 30000] });
    rec.role = stageId;
    c = cl;
    mediaConfigured = false;
    stage.connectAttempts = rec.connectAttempts;
    stage.connectAtMsAfterRef = rec.connectAtMsAfterRef;
    stage.attachAtMsAfterRef = rec.attachAtMsAfterRef;
    stage.sessionIdReturned = rec.sessionId;
    stage.sessionSame = rec.sessionId === S;
    stage.attachResult = rec.attachResult;
    stage.attachFollowup = rec.attachFollowup;
    // Directly send a single-field media.output.configure WITHOUT resending media.configure first.
    const single = await probe(`${stageId}_single_${singleField}`, { action: 'media.output.configure', [singleField]: singleValue }, {
      group: 'E',
      note: `${stageId}：带原 session_id 重连 attach 后，未重发 media.configure，只发 ${singleField}=${singleValue}`,
    });
    stage.single = brief(single);
    if (single.status !== 'accepted' && live()) {
      // Record whether an explicit media.configure is required first, then retry the single field.
      const mc2 = await probe(`${stageId}_media_configure`, MEDIA_CONFIGURE, {
        group: 'E',
        timeoutMs: 4000,
        note: `${stageId}：重连后补发 media.configure`,
      });
      stage.mediaConfigureAfterReattach = brief(mc2);
      if (mc2.status === 'accepted') {
        mediaConfigured = true;
        const single2 = await probe(`${stageId}_single_after_media_configure`, { action: 'media.output.configure', [singleField]: singleValue }, {
          group: 'E',
          note: `${stageId}：重发 media.configure 后再次只发 ${singleField}=${singleValue}`,
        });
        stage.singleAfterReconfigure = brief(single2);
      }
    }
    return stage;
  }

  // E set-up on the main connection.
  const eSet = await outputConfigure('E_set_triple_before_abrupt', eValues, { group: 'E', note: `重连持久性测试前设置特征三项：${JSON.stringify(eValues)}` });
  if (eSet.status !== 'accepted') throw new Error(`E set triple failed: ${eSet.status} ${eSet.error?.code ?? ''}`);
  out.reconnect.setup = brief(eSet);

  // E1: abrupt terminate -> immediate reconnect (original session_id) -> single volume_db.
  let t = Date.now();
  await runReconnectStage('E1_abrupt_immediate', {
    abrupt: true,
    waitMs: 0,
    singleField: 'volume_db',
    singleValue: V2,
    t0: t,
  });

  // Re-establish the distinctive triple on the E1 connection, then E2: abrupt + 10s.
  const eSet2 = await probe('E2_set_triple_before_abrupt_10s', { action: 'media.output.configure', ...eValues }, { group: 'E', note: 'E2 前重新设置特征三项' });
  out.reconnect.E2_set = brief(eSet2);
  if (eSet2.status !== 'accepted') throw new Error(`E2 set triple failed: ${eSet2.status}`);
  t = Date.now();
  await runReconnectStage('E2_abrupt_10s', {
    abrupt: true,
    waitMs: 10000,
    singleField: 'speed',
    singleValue: S2,
    t0: t,
  });

  // Re-establish the triple on the E2 connection, then E3: graceful session.close -> reconnect -> single delivery_lead_ms.
  const eSet3 = await probe('E3_set_triple_before_graceful', { action: 'media.output.configure', ...eValues }, { group: 'E', note: 'E3 前重新设置特征三项' });
  out.reconnect.E3_set = brief(eSet3);
  if (eSet3.status !== 'accepted') throw new Error(`E3 set triple failed: ${eSet3.status}`);
  t = Date.now();
  await runReconnectStage('E3_graceful_close', {
    abrupt: false,
    waitMs: 1000,
    singleField: 'delivery_lead_ms',
    singleValue: D2,
    t0: t,
  });

  // Close the E3 connection gracefully, then measure pure defaults on a brand-new session.
  if (live()) {
    out.reconnect.E3_finalClose = await closeGracefully(c);
    mediaConfigured = false;
  }
  {
    const fresh = await openConnection('P15-E-baseline-defaults', { memory_scope: 'user', delegation: { type: 'client' } });
    c = fresh.cl;
    mediaConfigured = false;
    const fmc = await probe('E_baseline_media_configure', MEDIA_CONFIGURE, { group: 'E-baseline', timeoutMs: 4000, note: '全新会话（无 session_id）：media.configure' });
    const base = { sessionId: fresh.rec.sessionId, mediaConfigure: brief(fmc), echo: null, sentSpeed: defaultSpeed ?? 1 };
    if (fmc.status === 'accepted') {
      mediaConfigured = true;
      const f = await probe('E_baseline_defaults', { action: 'media.output.configure', speed: base.sentSpeed }, {
        group: 'E-baseline',
        note: `全新会话：设 speed=${base.sentSpeed}（A1 观察到的默认值），回显另外两项默认值`,
      });
      base.echo = f.echo ?? null;
      base.status = f.status;
    }
    out.freshSessionDefaults = base;
    if (live()) out.freshSessionFinalClose = await closeGracefully(c);
  }

  // ---------------------------------------------------------------- summary
  const defaults = {
    volume_db: defaultVolume,
    speed: defaultSpeed,
    delivery_lead_ms: out.freshSessionDefaults?.echo?.delivery_lead_ms ?? null,
  };
  out.observedDefaults = defaults;

  function persistenceVerdict(stageId, echo) {
    const stage = out.reconnect[stageId];
    const e = echo ?? stage?.singleAfterReconfigure?.echo ?? stage?.single?.echo ?? null;
    if (!e) return null;
    const res = { echo: e, unchangedFields: {}, matchesDefaults: {}, allOtherFieldsOld: true, allOtherFieldsDefault: true };
    for (const k of ECHO_KEYS) {
      if (k === stage.singleField) continue;
      res.unchangedFields[k] = e[k] === eValues[k];
      res.matchesDefaults[k] = defaults[k] === null || defaults[k] === undefined ? null : e[k] === defaults[k];
      if (!res.unchangedFields[k]) res.allOtherFieldsOld = false;
      if (res.matchesDefaults[k] === false) res.allOtherFieldsDefault = false;
    }
    res.changedFieldValue = e[stage.singleField] ?? null;
    res.changedFieldMatchesRequested = e[stage.singleField] === stage.singleValue;
    return res;
  }

  out.reconnect.verdicts = {
    E1_abrupt_immediate: persistenceVerdict('E1_abrupt_immediate', out.reconnect.E1_abrupt_immediate?.single?.echo),
    E2_abrupt_10s: persistenceVerdict('E2_abrupt_10s', out.reconnect.E2_abrupt_10s?.single?.echo),
    E3_graceful_close: persistenceVerdict('E3_graceful_close', out.reconnect.E3_graceful_close?.single?.echo),
  };

  const fieldSummary = {};
  for (const field of ['delivery_lead_ms', 'speed', 'volume_db']) {
    const b = out.boundaries[field];
    fieldSummary[field] = {
      minAccepted: b?.lower?.minAccepted ?? null,
      maxRejectedBelow: b?.lower?.maxRejectedBelow ?? null,
      maxAccepted: b?.upper?.maxAccepted ?? null,
      minRejectedAbove: b?.upper?.minRejectedAbove ?? null,
      fractionalAccepted: (b?.fractionalAcceptedCount ?? 0) > 0,
      fractionalAcceptedCount: b?.fractionalAcceptedCount ?? 0,
      fractionalRejectedCount: b?.fractionalRejectedCount ?? 0,
    };
  }
  out.summary = {
    replyActionName: out.replyActionName,
    defaults,
    preConfiguredTiming: out.preConfiguredTiming?.status ?? null,
    emptyRequest: { status: out.steps.find((s) => s.id === 'A2_empty_object')?.status, error: out.steps.find((s) => s.id === 'A2_empty_object')?.error ?? null },
    unknownFieldOnly: { status: out.steps.find((s) => s.id === 'A2_unknown_field_only')?.status, error: out.steps.find((s) => s.id === 'A2_unknown_field_only')?.error ?? null },
    boundaries: fieldSummary,
    cumulative: out.cumulative
      ? { step2EchoedPreviousSpeed: out.cumulative.step2EchoedPreviousSpeed, step2EchoedNewVolume: out.cumulative.step2EchoedNewVolume, step3EchoAll: out.cumulative.step3EchoAll }
      : null,
    combined: out.combined
      ? { legalEchoMatches: out.combined.legal.echoMatchesRequest, illegalWholeRequestRejected: out.combined.illegal.wholeRequestRejected, illegalError: out.combined.illegal.error, m0Error: out.combined.m0Request.error, stateUnchangedAfterIllegal: out.combined.stateAfterIllegal.unchanged }
      : null,
    reconnect: {
      valuesBefore: eValues,
      E1: { sessionSame: out.reconnect.E1_abrupt_immediate?.sessionSame ?? null, connectAtMsAfterRef: out.reconnect.E1_abrupt_immediate?.connectAtMsAfterRef ?? null, attachAtMsAfterRef: out.reconnect.E1_abrupt_immediate?.attachAtMsAfterRef ?? null, singleStatus: out.reconnect.E1_abrupt_immediate?.single?.status ?? null, verdict: out.reconnect.verdicts?.E1_abrupt_immediate ?? null },
      E2: { sessionSame: out.reconnect.E2_abrupt_10s?.sessionSame ?? null, connectAtMsAfterRef: out.reconnect.E2_abrupt_10s?.connectAtMsAfterRef ?? null, attachAtMsAfterRef: out.reconnect.E2_abrupt_10s?.attachAtMsAfterRef ?? null, singleStatus: out.reconnect.E2_abrupt_10s?.single?.status ?? null, verdict: out.reconnect.verdicts?.E2_abrupt_10s ?? null },
      E3: { sessionSame: out.reconnect.E3_graceful_close?.sessionSame ?? null, connectAtMsAfterRef: out.reconnect.E3_graceful_close?.connectAtMsAfterRef ?? null, attachAtMsAfterRef: out.reconnect.E3_graceful_close?.attachAtMsAfterRef ?? null, singleStatus: out.reconnect.E3_graceful_close?.single?.status ?? null, verdict: out.reconnect.verdicts?.E3_graceful_close ?? null },
    },
  };
  out.notes.push('F：change_voice 与 media.output.configure 的关系按任务说明从略，未单独发送 change_voice。');
} catch (e) {
  out.error = { message: String(e?.message ?? e), httpStatus: e?.httpStatus ?? null, stack: String(e?.stack ?? '').split('\n').slice(0, 5) };
  console.log('P15 ERROR', e?.message ?? e);
  try {
    if (live()) {
      out.errorClose = await closeGracefully(c);
    } else {
      try { c?.terminate(); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

out.endedAt = nowIso();
out.durationMs = Date.now() - startedEpoch;
try {
  out.artifact = saveArtifact('p15-media-output-configure', out);
  console.log('saved', out.artifact);
} catch (e) {
  console.log('failed to save artifact', e?.message ?? e);
}
if (out.summary) console.log('P15_SUMMARY ' + JSON.stringify(out.summary));
process.exit(out.error ? 1 : 0);
