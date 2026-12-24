// M0 real-service probe helper library.
// SECURITY: the API key is read from the repository-root .env at runtime only.
// It is never written to disk, logged, or embedded in any saved frame.
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

export const PROBE_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(PROBE_DIR, '..', '..');
export const OUT_DIR = join(PROBE_DIR, 'out');
export const SDK_VERSION = '0.2.0';
export const DEFAULT_URL = 'wss://api.mosi.cn/v1/realtime';
export const DEFAULT_MODEL = 'moss-live-1.0';
export const PROBE_USER = 'dsh-concertante-m0-probe-user';

mkdirSync(OUT_DIR, { recursive: true });

function parseDotEnv(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[name] = value;
  }
  return out;
}

let cachedConfig;
export function getConfig() {
  if (cachedConfig) return cachedConfig;
  const envPath = join(REPO_ROOT, '.env');
  const fromFile = existsSync(envPath) ? parseDotEnv(readFileSync(envPath, 'utf8')) : {};
  const apiKey = (process.env.MOSS_LIVE_API_KEY || fromFile.MOSS_LIVE_API_KEY || '').trim();
  if (!apiKey) throw new Error('MOSS_LIVE_API_KEY is missing (expected in repo-root .env)');
  cachedConfig = {
    apiKey,
    url: process.env.MOSS_PROBE_URL || DEFAULT_URL,
    model: process.env.MOSS_PROBE_MODEL || DEFAULT_MODEL,
  };
  return cachedConfig;
}

const SECRET_KEY_RE = /(key|token|authorization|secret|password|credential|cookie)/i;

/** Recursively redact values whose field name looks secret; scrub the literal key from every string. */
export function redact(value, secret = '', seen = new WeakSet()) {
  if (typeof value === 'string') {
    let s = value;
    if (secret) s = s.split(secret).join('<redacted>');
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>');
    return s;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redact(item, secret, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) out[k] = '<redacted>';
      else out[k] = redact(v, secret, seen);
    }
    return out;
  } finally {
    seen.delete(value); // only true cycles on the current recursion path are circular; shared refs are duplicated
  }
}

export function nowIso() { return new Date().toISOString(); }

/** Compact preview of a long string for outbound echo logs (keeps logs small). */
export function previewString(s, max = 160) {
  if (typeof s !== 'string') return s;
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return `${chars.slice(0, max).join('')}…[len=${chars.length},bytes=${Buffer.byteLength(s, 'utf8')}]`;
}

/** Outgoing frames are logged in a size-bounded form (long text fields show only a preview). */
export function summarizeOutbound(message) {
  if (typeof message === 'string') {
    let parsed;
    try { parsed = JSON.parse(message); } catch { return previewString(message, 400); }
    return summarizeOutbound(parsed);
  }
  if (message === null || typeof message !== 'object') return message;
  if (Array.isArray(message)) return message.map((x) => summarizeOutbound(x));
  const out = {};
  for (const [k, v] of Object.entries(message)) {
    if (typeof v === 'string' && v.length > 240) out[k] = previewString(v, 160);
    else if (typeof v === 'string' && k === 'instructions' && v.length > 120) out[k] = previewString(v, 80);
    else if (k === 'content' && typeof v === 'string') out[k] = previewString(v, 200);
    else if (typeof v === 'object' && v !== null) out[k] = summarizeOutbound(v);
    else out[k] = v;
  }
  return out;
}

/** Give each uniquely-named long string a short fingerprint so the report can cite it without dumping it. */
export function fingerprint(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return { chars: Array.from(s).length, utf8Bytes: Buffer.byteLength(s, 'utf8'), utf16Units: s.length, fnv1a32: (h >>> 0).toString(16).padStart(8, '0') };
}

export function summarizeBinary(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const head = b.subarray(0, Math.min(32, b.length));
  return { bytes: b.length, headHex: head.toString('hex'), firstInt16LE: b.length >= 2 ? b.readInt16LE(0) : null };
}

/**
 * Low-level recording WebSocket probe client.
 * All sent/received frames are kept in memory as redacted-record-ready entries.
 */
export class ProbeClient {
  constructor(label, options = {}) {
    this.label = label;
    this.cfg = getConfig();
    this.options = options;
    this.timeline = [];
    this.events = [];
    this.binary = [];
    this.closeInfo = null;
    this.ws = null;
    this.openedAt = null;
    this.listeners = new Set();
    this.httpUpgrade = null;
    this.t0 = Date.now();
  }

  elapsed() { return Date.now() - this.t0; }

  record(dir, kind, payload, extra = {}) {
    const entry = { t: nowIso(), ms: this.elapsed(), dir, kind, ...extra, ...payload };
    this.timeline.push(entry);
    return entry;
  }

  /** Build the upstream URL. user/model only in query; credentials only in Authorization header. */
  buildUrl({ user = PROBE_USER, model = this.cfg.model, extraParams } = {}) {
    const u = new URL(this.cfg.url);
    if (model) u.searchParams.set('model', model);
    if (user) u.searchParams.set('user', user);
    if (extraParams) for (const [k, v] of Object.entries(extraParams)) u.searchParams.set(k, v);
    return u.toString();
  }

  async connect(opts = {}) {
    const url = this.buildUrl(opts);
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.cfg.apiKey}` },
      followRedirects: false,
      handshakeTimeout: opts.handshakeTimeoutMs ?? 15000,
      maxPayload: 32 * 1024 * 1024,
      autoPong: opts.autoPong ?? true,
      perMessageDeflate: false,
    });
    this.ws = ws;
    ws.on('upgrade', (res) => {
      this.httpUpgrade = { statusCode: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])) };
    });
    ws.on('open', () => { this.openedAt = Date.now(); this.record('system', 'open', { readyState: ws.readyState }); });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const meta = summarizeBinary(b);
        const entry = this.record('in', 'binary', meta);
        this.binary.push({ ms: entry.ms, t: entry.t, size: b.length, buf: b });
        this._emit({ _binary: true, ms: entry.ms, t: entry.t, size: b.length, buf: b });
        return;
      }
      let parsed;
      const text = data.toString();
      try { parsed = JSON.parse(text); } catch { parsed = { _unparsed: previewString(text, 400) }; }
      this.record('in', 'json', { frame: parsed });
      const meta = { frame: parsed, ms: this.elapsed(), t: nowIso() };
      this.events.push(meta);
      this._emit(meta);
    });
    ws.on('ping', (payload) => this.record('in', 'ws-ping', { payloadHex: Buffer.from(payload ?? []).toString('hex') }));
    ws.on('pong', (payload) => this.record('in', 'ws-pong', { payloadHex: Buffer.from(payload ?? []).toString('hex') }));
    let rejectUpgrade;
    ws.on('unexpected-response', (req, res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        this.httpUpgrade = { statusCode: res.statusCode, headers: res.headers, bodyPreview: previewString(Buffer.concat(chunks).toString('utf8'), 300) };
        this.record('system', 'unexpected-response', { statusCode: res.statusCode, bodyPreview: this.httpUpgrade.bodyPreview });
        rejectUpgrade?.(Object.assign(new Error(`HTTP ${res.statusCode} on WebSocket upgrade`), { httpStatus: res.statusCode }));
      });
    });
    ws.on('error', (err) => this.record('system', 'error', { code: err.code || null, message: err.message }));
    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf ? reasonBuf.toString() : '';
      this.closeInfo = { code, reason, ms: this.elapsed(), t: nowIso() };
      this.record('system', 'close', { code, reason });
      this._emit({ _close: true, code, reason });
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connect timeout')), opts.handshakeTimeoutMs ?? 15000);
      rejectUpgrade = reject;
      const onOpen = () => { clearTimeout(timer); ws.off('error', onErr); resolve(); };
      const onErr = (e) => { clearTimeout(timer); ws.off('open', onOpen); reject(e); };
      ws.once('open', onOpen);
      ws.once('error', onErr);
    });
    return this;
  }

  _emit(item) {
    for (const l of [...this.listeners]) l(item);
  }

  onFrame(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  sendJson(obj, note) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('socket not open');
    const entry = { t: nowIso(), ms: this.elapsed(), dir: 'out', kind: 'json', frame: summarizeOutbound(obj), ...(note ? { note } : {}) };
    this.timeline.push(entry);
    this.ws.send(JSON.stringify(obj));
    return entry;
  }

  sendBinary(buf, note) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('socket not open');
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const entry = { t: nowIso(), ms: this.elapsed(), dir: 'out', kind: 'binary', bytes: b.length, firstByte: b[0], ...(note ? { note } : {}) };
    this.timeline.push(entry);
    this.ws.send(b, { binary: true });
    return entry;
  }

  /** Wait until predicate(frame) truthy. Resolves {frame, ms, t}; rejects on timeout or close. */
  waitFor(predicate, timeoutMs = 5000, { sinceMs = 0, label = 'frame', allowClose = false } = {}) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => finish(null, new Error(`timeout waiting ${label} after ${timeoutMs}ms`)), timeoutMs);
      const off = this.onFrame((item) => {
        if (done) return;
        if (item._close) {
          if (allowClose) { finish({ close: true, code: item.code, reason: item.reason }); return; }
          finish(null, Object.assign(new Error(`socket closed (${item.code} ${item.reason}) while waiting ${label}`), { close: item }));
          return;
        }
        if (item._binary) return;
        const f = item.frame;
        let ok = false;
        try { ok = predicate(f, item); } catch { ok = false; }
        if (ok) finish({ frame: f, ms: this.elapsed(), t: nowIso() });
      });
      const finish = (value, err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        err ? reject(err) : resolve(value);
      };
    });
  }

  waitEvent(action, timeoutMs = 5000, opts = {}) {
    return this.waitFor((f) => f && (f.action === action || f.type === action), timeoutMs, { ...opts, label: opts.label ?? action });
  }

  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async close(code = 1000, reason = 'probe-done') {
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      ws.once('close', () => { clearTimeout(timer); resolve(); });
    });
    try { ws.close(code, reason); } catch {}
    await closed;
    if (ws.readyState !== WebSocket.CLOSED) { try { ws.terminate(); } catch {} }
  }

  terminate() { try { this.ws?.terminate(); } catch {} }
}

/**
 * Graceful hangup discovered in the third-party reference (RTA): application-level
 * `session.close` -> server `session.closed`, then close the transport.
 * Returns the observed ack frame (or null / {timeout:true}).
 */
export async function closeSession(client, { timeoutMs = 5000, transportClose = true } = {}) {
  let ack = null;
  if (client.ws && client.ws.readyState === WebSocket.OPEN) {
    const waiter = client.waitFor((f) => f?.action === 'session.closed' || f?.action === 'error', timeoutMs, { label: 'session.closed', allowClose: true }).catch((e) => ({ timeout: true, error: e.message }));
    client.sendJson({ action: 'session.close' });
    ack = await waiter;
  }
  if (transportClose) await client.close(1000, 'probe-done');
  return ack;
}

/** Connect, retrying only on HTTP 429 (concurrency/rate limit) with the given back-off delays. */
export async function connectWithRetry(client, opts = {}, { delays = [5000, 10000, 15000, 20000, 30000], log = () => {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    const startedAt = nowIso();
    try {
      const res = await client.connect(opts);
      log({ attempt, startedAt, ok: true, ms: client.elapsed() });
      return res;
    } catch (e) {
      log({ attempt, startedAt, ok: false, status: e.httpStatus ?? null, message: e.message, upgrade: client.httpUpgrade?.statusCode ?? null });
      if (e.httpStatus !== 429 || attempt >= delays.length) throw e;
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}

/** attach_session + wait for session_attached (or error/close). Records everything. */
export async function attach(client, attachFrame = {}, timeoutMs = 15000) {
  const frame = { action: 'attach_session', ...attachFrame };
  const waiter = client.waitFor((f) => f?.action === 'session_attached' || f?.action === 'error', timeoutMs, { label: 'attach result', allowClose: true });
  client.sendJson(frame);
  let result;
  try { result = await waiter; } catch (e) { result = { error: e.message }; }
  return result;
}

/** Write a redacted JSON artifact under scripts/probe/out/. */
export function saveArtifact(name, data) {
  const secret = getConfig().apiKey;
  const safe = redact(data, secret);
  const path = join(OUT_DIR, name.endsWith('.json') ? name : `${name}.json`);
  writeFileSync(path, JSON.stringify(safe, null, 2), 'utf8');
  return path;
}

export function makeEventId() { return randomUUID(); }

/** PCM helpers: mono s16le. */
export function silencePcm(ms, sampleRate = 16000) {
  return Buffer.alloc(Math.round(sampleRate * ms / 1000) * 2);
}

export function sinePcm(ms, { sampleRate = 16000, freq = 440, amplitude = 0.25 } = {}) {
  const samples = Math.round(sampleRate * ms / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / sampleRate) * amplitude * 32767), i * 2);
  }
  return buf;
}

/** Read a RIFF/WAVE file and return the raw PCM data chunk (validated as mono s16le at expected rate). */
export function loadWavPcm16(path, expectedRate = 16000) {
  const b = readFileSync(path);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`not a WAV file: ${path}`);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), sampleRate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    if (id === 'data') { data = b.subarray(body, Math.min(b.length, body + size)); break; }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`WAV missing fmt/data: ${path}`);
  if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1 || fmt.sampleRate !== expectedRate) throw new Error(`unexpected WAV format ${JSON.stringify(fmt)} (need mono s16le ${expectedRate}Hz): ${path}`);
  return data;
}

/** Split PCM16 into fixed 20ms frames (320 samples at 16 kHz = 640 bytes). */
export function splitFrames(pcm, samplesPerFrame = 320) {
  const frameBytes = samplesPerFrame * 2;
  const out = [];
  for (let off = 0; off + frameBytes <= pcm.length; off += frameBytes) out.push(pcm.subarray(off, off + frameBytes));
  return out;
}

/** Build tagged-v1 input frame: tag byte 0 + raw PCM16. */
export function tagged(frame) {
  const out = Buffer.alloc(frame.length + 1);
  out[0] = 0;
  frame.copy(out, 1);
  return out;
}

/** Real-time paced streaming of PCM frames (20ms cadence by default). Records each frame compactly. */
export async function streamPcm(client, pcm, { taggedV1 = true, sampleRate = 16000, frameMs = 20, realtime = true, limitMs, note } = {}) {
  const samples = Math.round(sampleRate * frameMs / 1000);
  const frames = splitFrames(pcm, samples);
  let sent = 0;
  const start = Date.now();
  for (const frame of frames) {
    if (!client.ws || client.ws.readyState !== WebSocket.OPEN) break;
    if (limitMs !== undefined && Date.now() - start > limitMs) break;
    const payload = taggedV1 ? tagged(frame) : frame;
    client.sendBinary(payload, note ?? (taggedV1 ? 'tagged-v1' : 'raw-pcm16'));
    sent++;
    if (realtime) {
      const target = start + sent * frameMs;
      const wait = target - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  }
  return { framesSent: sent, ms: Date.now() - start, frameBytes: samples * 2, payloadBytes: samples * 2 + (taggedV1 ? 1 : 0) };
}

/** Append any newly arriving events to a collector while a step runs. */
export function collect(client) {
  const items = [];
  const off = client.onFrame((item) => {
    if (item._close || item._binary) return;
    const f = item.frame;
    items.push({ ms: item.ms, action: f.action ?? f.type ?? null, frame: f });
  });
  return { items, stop: off };
}

/**
 * Playback ledger, same rules as the official browser-demo: each downstream binary
 * corresponds to the oldest pending `response.audio.context`; ack chunks and completed runs.
 * Returns live arrays so callers can inspect audio/contexts after stopping.
 */
export function autoAckPlayback(client, { sendChunkAck = true, sendCompleted = true, sendStopped = true } = {}) {
  const pending = [];
  const contexts = [];
  const audio = [];
  const sent = [];
  const safeSend = (frame) => {
    if (!client.ws || client.ws.readyState !== WebSocket.OPEN) return;
    try { client.sendJson(frame, 'auto-ack'); sent.push(frame); } catch {}
  };
  const off = client.onFrame((item) => {
    if (item._close) return;
    if (item._binary) {
      const ctx = pending.shift() ?? null;
      const rec = { ms: item.ms, t: item.t, size: item.size, ctx };
      audio.push(rec);
      if (ctx && sendChunkAck) safeSend({ action: 'playback.chunk.completed', chunk_id: ctx.chunk_id, run_id: ctx.run_id, turn_id: ctx.turn_id });
      return;
    }
    const f = item.frame ?? {};
    const d = f.data && typeof f.data === 'object' && !Array.isArray(f.data) ? f.data : f;
    if (f.action === 'response.audio.context' && d.chunk_id) {
      pending.push({ ...d });
      contexts.push({ ms: item.ms, ...d });
    } else if (f.action === 'response.audio.done') {
      if (sendCompleted) safeSend({ action: 'playback.completed', run_id: d.run_id, turn_id: d.turn_id });
    } else if (f.action === 'response.audio.stop') {
      if (sendStopped) safeSend({ action: 'playback.stopped', run_id: d.run_id, turn_id: d.turn_id, played_audio_ms: 0, reason: 'probe-skip' });
    }
  });
  return { stop: off, contexts, audio, pending, sent };
}

export function brief(frame, maxLen = 500) {
  const s = JSON.stringify(frame);
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}
