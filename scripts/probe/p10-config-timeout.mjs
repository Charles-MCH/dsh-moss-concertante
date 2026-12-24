// P10 — reproduce the GUI "开始通话" failure: attach OK, then
// `session.update` never completes a matching ack within the plugin's 10s
// configureTimeoutMs. One fresh connection per variant; strictly serial.
//
// SECURITY: the API key is read from repo-root .env at runtime only (lib.mjs).
// It is never printed, written, or embedded in the artifact; saveArtifact()
// scrubs every string and secret-named field as a second line of defence.
//
// Usage:
//   node scripts/probe/p10-config-timeout.mjs
//   node scripts/probe/p10-config-timeout.mjs --only=full,trio,tools_only
//   node scripts/probe/p10-config-timeout.mjs --all
//   node scripts/probe/p10-config-timeout.mjs --out=p10-config-timeout
//
// Variants are declared below. The patch for the "full" variant mirrors
// GlobalVoiceManager.buildConfigureOptions(DEFAULT_PROFILE) exactly
// (src/manager.ts:2109-2130): persona{name}, instructions=buildInstructions(),
// the 6 foreground tool schemas, scenario{preset:'normal'}, reply_language:'zh',
// idle_timeout_s:30, wake_policy:{type:'speech'}; media.configure 24000 Hz.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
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
  fingerprint,
} from './lib.mjs';
import { buildInstructions, DEFAULT_STABLE_USER_ID } from '../../dist/manager.js';
import { foregroundToolSchemas } from '../../dist/sessions/tools.js';
import { DEFAULT_PROFILE } from '../../dist/types.js';

const cfg = getConfig();
const args = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (m) args[m[1]] = m[2] ?? 'true';
}

// M0 probes used this id with memory_scope:'session'. The plugin uses
// profile.stableUserId || DEFAULT_STABLE_USER_ID and memory_scope:'user'.
const M0_PROBE_USER = 'dsh-concertante-m0-probe-user';
const PLUGIN_USER = DEFAULT_STABLE_USER_ID;
const PLUGIN_TIMEOUT_MS = 10_000;
const WAIT_MS = Number(args.wait ?? 10_500); // observe past the plugin's 10s deadline
const MEDIA_WAIT_MS = 6_000;
const OUT_NAME = args.out || 'p10-config-timeout';

/* -------------------------------------------------------------------------- */
/* Build the exact configure patch from the same compiled code the plugin uses */
/* -------------------------------------------------------------------------- */
const persona = { name: DEFAULT_PROFILE.personaName };
const instructions = buildInstructions({ ...DEFAULT_PROFILE });
const tools = foregroundToolSchemas();
const PARTS = {
  persona,
  instructions,
  tools,
  scenario: { preset: 'normal' },
  reply_language: 'zh',
  idle_timeout_s: 30,
  wake_policy: { type: 'speech' },
};
// Key order mirrors validateConfigure()/buildConfigureOptions().
const ORDER = ['persona', 'instructions', 'tools', 'scenario', 'reply_language', 'idle_timeout_s', 'wake_policy'];

function makePatch(keys, overrides = {}, omit = []) {
  const session = {};
  for (const k of ORDER) {
    if (omit.includes(k)) continue;
    if (overrides[k] !== undefined) session[k] = overrides[k];
    else if (keys.includes(k)) session[k] = PARTS[k];
  }
  return session;
}

const FULL = makePatch(ORDER);

function readPersistedState() {
  try {
    const p = join(homedir(), '.dsh', 'moss-concertante', 'manager-state.json');
    if (!existsSync(p)) return { path: p, exists: false };
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return { path: p, exists: true, lastMossSessionId: typeof j.lastMossSessionId === 'string' ? j.lastMossSessionId : null };
  } catch (e) {
    return { exists: false, error: e.message };
  }
}
const persisted = readPersistedState();

/* -------------------------------------------------------------------------- */
/* Variants                                                                    */
/* -------------------------------------------------------------------------- */
const variants = [];
function add(v) { variants.push(v); }

// Default group (serial). Every variant gets a fresh socket + fresh session.
add({ id: 'baseline_empty', label: '基线：session:{}', patch: () => makePatch([]) });
add({ id: 'trio', label: '(a) 三件套 persona+instructions(默认)+tools(6个真实 schema)', patch: () => makePatch(['persona', 'instructions', 'tools']) });
add({ id: 'trio_scenario_lang', label: '(b) 三件套 + scenario{normal} + reply_language:zh', patch: () => makePatch(['persona', 'instructions', 'tools', 'scenario', 'reply_language']) });
add({ id: 'trio_idle_wake', label: '(c) 三件套 + idle_timeout_s:30 + wake_policy:speech', patch: () => makePatch(['persona', 'instructions', 'tools', 'idle_timeout_s', 'wake_policy']) });
add({ id: 'full', label: '(d) 完整 patch = 插件 buildConfigureOptions(DEFAULT_PROFILE)', patch: () => FULL });
add({ id: 'trio_wake', label: '隔离：三件套 + wake_policy:speech（不含 idle/scenario/lang）', patch: () => makePatch(['persona', 'instructions', 'tools', 'wake_policy']) });
add({ id: 'trio_idle', label: '隔离：三件套 + idle_timeout_s:30（无 wake）', patch: () => makePatch(['persona', 'instructions', 'tools', 'idle_timeout_s']) });
add({ id: 'trio_scenario_lang_wake', label: '隔离：三件套 + scenario + reply_language + wake（无 idle）', patch: () => makePatch(['persona', 'instructions', 'tools', 'scenario', 'reply_language', 'wake_policy']) });
add({ id: 'trio_scenario_lang_idle', label: '隔离：三件套 + scenario + reply_language + idle（无 wake）', patch: () => makePatch(['persona', 'instructions', 'tools', 'scenario', 'reply_language', 'idle_timeout_s']) });
add({ id: 'full_wake_none', label: '对照：完整 patch 但 wake_policy:{type:"none"}', patch: () => makePatch(ORDER, { wake_policy: { type: 'none' } }) });
add({ id: 'full_no_tools', label: '隔离：完整 patch 去掉 tools', patch: () => makePatch(ORDER, {}, ['tools']) });
add({ id: 'full_probe_user', label: '对照：完整 patch 但 user=M0 探针用户 dsh-concertante-m0-probe-user（memory_scope:user）', user: M0_PROBE_USER, patch: () => FULL });
add({ id: 'tools_only', label: '仅 tools:6 个真实 schema（检查是否被拒 / 回显形状）', patch: () => makePatch(['tools']) });
add({ id: 'tools_only_probe_user', label: '仅 tools:6 个真实 schema + M0 探针用户', user: M0_PROBE_USER, patch: () => makePatch(['tools']) });
add({ id: 'wake_only', label: '仅 wake_policy:{type:"speech"}（看会话是否立即 paused）', patch: () => makePatch(['wake_policy']) });
add({ id: 'idle_wake_only', label: '仅 idle_timeout_s:30 + wake_policy:speech', patch: () => makePatch(['idle_timeout_s', 'wake_policy']) });
add({ id: 'scenario_lang_idle_wake', label: '无 persona/instructions/tools：仅 scenario+reply_language+idle+wake', patch: () => makePatch(['scenario', 'reply_language', 'idle_timeout_s', 'wake_policy']) });
add({ id: 'reply_language_auto', label: '隔离：三件套 + reply_language:"auto" + idle + wake', patch: () => makePatch(['persona', 'instructions', 'tools', 'idle_timeout_s', 'wake_policy'], { reply_language: 'auto' }) });
add({ id: 'full_reattach_last', label: '完整 patch，attach 带持久化的 lastMossSessionId（模拟上次通话后的再次"开始通话"）', sessionId: persisted.lastMossSessionId ?? null, patch: () => FULL });

// Extra group: individual tool schemas + instructions length boundaries.
for (const t of tools) {
  add({ id: `single_tool_${t.name}`, label: `仅 tools:[${t.name}]（逐工具定位 schema 拒绝）`, extra: true, patch: () => makePatch([], { tools: [t] }) });
}
add({ id: 'instructions_2000_only', label: '仅 instructions："规"×2000（约 6000 UTF-8 字节）', extra: true, patch: () => makePatch([], { instructions: '规'.repeat(2000) }) });
add({ id: 'instructions_16000_only', label: '仅 instructions："a"×16000（M0 已测上限接受）', extra: true, patch: () => makePatch([], { instructions: 'a'.repeat(16000) }) });
add({ id: 'instructions_16001_only', label: '仅 instructions："a"×16001（M0 已测上限拒绝）', extra: true, patch: () => makePatch([], { instructions: 'a'.repeat(16001) }) });
add({ id: 'full_long_instructions', label: '完整 patch，但 instructions="a"×16000 + 其余全部字段', extra: true, patch: () => makePatch(ORDER, { instructions: 'a'.repeat(16000) }) });

// Legacy M0-style patch: memory_scope stays 'user' here (only user id differs) unless noted.
let selected;
if (args.only) {
  const ids = args.only.split(',').map((s) => s.trim()).filter(Boolean);
  selected = variants.filter((v) => ids.includes(v.id));
  const missing = ids.filter((id) => !variants.some((v) => v.id === id));
  if (missing.length) { console.error('unknown variant ids:', missing.join(',')); process.exit(2); }
} else if (args.all) {
  selected = variants;
} else {
  selected = variants.filter((v) => !v.extra);
}

/* -------------------------------------------------------------------------- */
/* Replica of MossConnection.sessionUpdateAckMatches (src/moss/connection.ts) */
/* -------------------------------------------------------------------------- */
function isRecord(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function sstr(v) { return typeof v === 'string' ? v : undefined; }

function evaluateAck(patch, rawData) {
  const d = isRecord(rawData) ? rawData : {};
  const errText = sstr(d.error);
  const info = {
    dataFieldNames: Object.keys(d),
    hasError: Object.prototype.hasOwnProperty.call(d, 'error'),
    errorType: typeof d.error,
    errorValue: d.error,
    hasTools: Object.prototype.hasOwnProperty.call(d, 'tools'),
    toolsIsArray: Array.isArray(d.tools),
    toolsType: Array.isArray(d.tools) ? 'array' : typeof d.tools,
    toolsLength: Array.isArray(d.tools) ? d.tools.length : null,
    toolsFirstItemsTypes: Array.isArray(d.tools) ? d.tools.slice(0, 8).map((x) => (x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x)) : null,
    reply_language: d.reply_language,
  };
  // line 1958
  if (errText !== undefined && errText !== '') return { matched: true, branch: 'ack-carries-server-error', info };
  // line 1959
  if (errText === undefined && !Array.isArray(d.tools)) return { matched: false, reason: 'error-absent-and-tools-not-array', info };
  // line 1961
  if ('reply_language' in patch && d.reply_language !== undefined && d.reply_language !== patch.reply_language) {
    return { matched: false, reason: 'reply_language-mismatch', expectedReplyLanguage: patch.reply_language, info };
  }
  // lines 1962-1969
  if (Array.isArray(patch.tools)) {
    if (!Array.isArray(d.tools)) return { matched: false, reason: 'tools-echo-missing', info };
    const expected = patch.tools
      .map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : ''))
      .filter((name) => name !== '');
    const actual = d.tools.filter((name) => typeof name === 'string');
    if (expected.length !== actual.length || expected.some((name, index) => name !== actual[index])) {
      return { matched: false, reason: 'tools-echo-mismatch', expected, actual, info };
    }
  }
  return { matched: true, branch: 'matched', info };
}

function extractError(frame) {
  const d = isRecord(frame?.data) ? frame.data : {};
  const e = d.error;
  if (isRecord(e)) return { code: sstr(e.code) ?? null, message: sstr(e.message) ?? null, client_event_id: sstr(e.client_event_id) ?? null };
  if (typeof e === 'string') return { code: null, message: e };
  return { code: sstr(d.code) ?? null, message: sstr(d.message) ?? null };
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                      */
/* -------------------------------------------------------------------------- */
const out = {
  probe: 'P10',
  title: '真实通话 configure 超时复现：attach 成功但 session.update 10s 内无匹配 ack',
  sdkVersion: SDK_VERSION,
  node: process.version,
  startedAt: nowIso(),
  config: {
    credentialSource: 'repo-root .env (never logged)',
    url: cfg.url,
    model: cfg.model,
    pluginUser: PLUGIN_USER,
    m0ProbeUser: M0_PROBE_USER,
    pluginConfigureTimeoutMs: PLUGIN_TIMEOUT_MS,
    observeWindowMs: WAIT_MS,
    mediaOutputSampleRate: 24000,
    persistedStatePath: persisted.path,
    persistedLastMossSessionId: persisted.lastMossSessionId ?? null,
  },
  payloadMeta: {
    persona,
    instructions: { ...fingerprint(instructions), preview: instructions.slice(0, 120) },
    tools: tools.map((t) => ({ name: t.name, chars: JSON.stringify(t).length })),
    toolsJsonBytes: Buffer.byteLength(JSON.stringify(tools)),
    fullPatchJsonBytes: Buffer.byteLength(JSON.stringify(FULL)),
    fullPatchTopLevelFields: Object.keys(FULL),
  },
  patches: {
    full: FULL,
  },
  matchReplica: {
    source: 'src/moss/connection.ts:1956-1971 sessionUpdateAckMatches + dispatchFrame:1838-1843',
    note: 'matched=false means the plugin ignores this session.updated and keeps the session.update round-trip pending until configureTimeoutMs (10s).',
  },
  variants: [],
  summary: [],
};

console.log(`P10 start ${out.startedAt} user=${PLUGIN_USER} model=${cfg.model} variants=${selected.map((v) => v.id).join(',')}`);

let fatal = null;
try {
  for (let vi = 0; vi < selected.length; vi++) {
    const v = selected[vi];
    const patch = v.patch();
    const user = v.user ?? PLUGIN_USER;
    const rec = {
      id: v.id,
      label: v.label,
      index: vi,
      startedAt: nowIso(),
      user,
      attachSessionIdRequested: v.sessionId === undefined ? null : v.sessionId,
      patchFields: Object.keys(patch),
      patchSummary: summarizeOutbound({ action: 'session.update', session: patch }),
      patchMeta: {
        bytes: Buffer.byteLength(JSON.stringify({ action: 'session.update', session: patch })),
        instructions: patch.instructions !== undefined ? fingerprint(patch.instructions) : null,
        tools: Array.isArray(patch.tools) ? patch.tools.map((t) => t?.name ?? null) : null,
      },
      attach: null,
      sessionUpdate: null,
      frames: [],
      ack: null,
      outcome: null,
      media: null,
      close: null,
      fatal: null,
    };
    const c = new ProbeClient(`P10:${v.id}`);
    try {
      console.log(`\n[${v.id}] ${v.label}`);
      console.log(`  patch keys=${Object.keys(patch).join(',')} bytes=${rec.patchMeta.bytes} user=${user} session_id=${JSON.stringify(rec.attachSessionIdRequested)}`);
      await connectWithRetry(c, { user, model: cfg.model }, {
        delays: [2000, 4000, 6000, 10000, 15000, 20000, 30000],
        log: (x) => console.log('  connect', JSON.stringify(x)),
      });
      rec.httpUpgradeStatus = c.httpUpgrade?.statusCode ?? null;

      const attachFrame = { session_id: rec.attachSessionIdRequested, memory_scope: 'user', delegation: { type: 'client' } };
      const a = await attach(c, attachFrame, 15000);
      rec.attach = {
        sentFrame: attachFrame,
        receivedAtMs: a?.ms ?? null,
        action: a?.frame?.action ?? null,
        data: a?.frame?.data ?? null,
        error: a?.error ?? null,
        frame: a?.frame ? redact(a.frame, cfg.apiKey) : null,
      };
      const attachOk = rec.attach.action === 'session_attached' && rec.attach.data?.delegation === 'client';
      console.log(`  attach: ${rec.attach.action ?? 'none'} ${rec.attach.error ?? ''} session_id=${rec.attach.data?.session_id ?? '-'} delegation=${rec.attach.data?.delegation ?? '-'} memory_scope=${rec.attach.data?.memory_scope ?? '-'} actual_model_id=${rec.attach.data?.actual_model_id ?? '-'}`);
      if (!attachOk) {
        rec.outcome = 'attach-failed';
        rec.close = { ack: await closeSession(c, { timeoutMs: 3000 }).catch((e) => ({ error: e.message })), closeInfo: c.closeInfo };
        out.variants.push(rec);
        console.log(`  outcome=${rec.outcome}`);
        await c.sleep(800);
        continue;
      }

      // ---- session.update round-trip observation ----
      const sentAt = c.elapsed();
      let closed = null;
      let matchedAck = null;
      let firstAckEval = null;
      const errorFrames = [];
      const off = c.onFrame((item) => {
        if (item._close) { closed = { dtMs: item.ms - sentAt, code: item.code, reason: item.reason }; return; }
        if (item._binary) return;
        const f = item.frame;
        const action = f?.action ?? f?.type ?? null;
        const entry = { dtMs: item.ms - sentAt, ms: item.ms, action, data: f?.data ?? null };
        if (action === 'session.updated') {
          const ev = evaluateAck(patch, f.data);
          entry.ackEval = ev;
          if (!firstAckEval) firstAckEval = { ...ev, dtMs: entry.dtMs };
          if (ev.matched && !matchedAck) matchedAck = { dtMs: entry.dtMs, ms: item.ms, eval: ev };
        }
        if (action === 'error') errorFrames.push({ dtMs: item.ms - sentAt, ...extractError(f) });
        rec.frames.push(entry);
      });
      const sentFrame = { action: 'session.update', session: patch };
      c.sendJson(sentFrame, `P10:${v.id}:session.update`);
      const waitMs = WAIT_MS;
      while (!closed && errorFrames.length === 0 && !matchedAck && c.elapsed() - sentAt < waitMs) await c.sleep(20);
      const stoppedAfterMs = c.elapsed() - sentAt;

      // Give a matched ack a tiny beat to flush same-batch frames (P2 saw paused+updated same ms).
      if (matchedAck) await c.sleep(120);

      rec.sessionUpdate = {
        sentAtMs: sentAt,
        waitWindowMs: waitMs,
        stoppedAfterMs,
        matchedWithin10s: matchedAck !== null && matchedAck.dtMs <= PLUGIN_TIMEOUT_MS,
        matchedAck: matchedAck ? { dtMs: matchedAck.dtMs, branch: matchedAck.eval.branch, info: matchedAck.eval.info } : null,
        firstSessionUpdatedEval: firstAckEval,
        errorFrames,
        socketClosedEarly: closed,
        framesAfterSend: rec.frames.map((f) => ({ dtMs: f.dtMs, action: f.action, ...(f.ackEval ? { ackMatched: f.ackEval.matched, ackBranch: f.ackEval.branch ?? null, ackReason: f.ackEval.reason ?? null, ackInfo: f.ackEval.info } : {}) })),
      };

      if (errorFrames.length > 0) {
        rec.outcome = 'server-error-frame';
      } else if (closed) {
        rec.outcome = matchedAck ? 'ack-matched-then-closed' : 'socket-closed-before-ack';
      } else if (matchedAck) {
        rec.outcome = matchedAck.eval.branch === 'ack-carries-server-error' ? 'ack-with-server-error-in-session.updated' : 'ack-matched';
      } else {
        rec.outcome = `timeout-no-matching-ack (${firstAckEval ? firstAckEval.reason : 'no session.updated at all'})`;
      }

      // ---- media.configure: plugin sends it only after a matched session.update ----
      const shouldSendMedia = rec.outcome === 'ack-matched' || (v.mediaAlwaysAfterMismatch === true);
      if (shouldSendMedia) {
        const mediaSentAt = c.elapsed();
        const mediaFrame = {
          action: 'media.configure',
          profile: 'standard',
          output_audio: { format: 'pcm16', sample_rate: 24000 },
          input_audio: { format: 'pcm16' },
          playback: 'client',
        };
        const before = rec.frames.length;
        c.sendJson(mediaFrame, `P10:${v.id}:media.configure`);
        let mediaMatched = null;
        let mediaError = null;
        while (!closed && c.elapsed() - mediaSentAt < MEDIA_WAIT_MS) {
          const fresh = rec.frames.slice(before).filter((f) => f.action === 'media.configured' || f.action === 'error');
          for (const f of fresh) {
            if (f.action === 'error') { mediaError = mediaError ?? { dtMs: f.dtMs, data: f.data }; continue; }
            const d = isRecord(f.data) ? f.data : {};
            const err = sstr(d.error);
            const rate = isRecord(d.output_audio) ? d.output_audio.sample_rate : undefined;
            if (err !== undefined && err !== '') { mediaError = mediaError ?? { dtMs: f.dtMs, data: f.data }; continue; }
            if (rate === 16000 || rate === 24000 || rate === 48000) {
              mediaMatched = { dtMs: f.dtMs, outputSampleRate: rate, data: d, matchedRequestedRate: rate === 24000 };
            }
          }
          if (mediaMatched || mediaError) break;
          await c.sleep(20);
        }
        await c.sleep(600); // trailing frames (e.g. paused/resumed)
        rec.media = {
          afterMismatch: v.mediaAlwaysAfterMismatch === true,
          sentFrame: mediaFrame,
          matched: mediaMatched,
          error: mediaError,
          frames: rec.frames.slice(before).map((f) => ({ dtMs: f.dtMs, action: f.action, data: f.data })),
        };
      }

      off();
      // Graceful hangup: session.close -> session.closed -> WS close. (Probe never terminates on its own.)
      let closeAck;
      try { closeAck = await closeSession(c, { timeoutMs: 5000 }); } catch (e) { closeAck = { error: e.message }; }
      rec.close = { ack: closeAck, closeInfo: c.closeInfo };
      const briefFrames = rec.frames.slice(0, 8).map((f) => `${f.dtMs}ms:${f.action}${f.ackEval ? (f.ackEval.matched ? '[MATCH]' : `[NO-MATCH:${f.ackEval.reason}]`) : ''}`);
      console.log(`  outcome=${rec.outcome} | frames: ${briefFrames.join(' , ') || '∅'}${rec.frames.length > 8 ? ` …(+${rec.frames.length - 8})` : ''}`);
      if (rec.media) console.log(`  media.configure: ${rec.media.matched ? `media.configured ${rec.media.matched.dtMs}ms rate=${rec.media.matched.outputSampleRate}` : rec.media.error ? `error ${JSON.stringify(rec.media.error.data)}` : 'no response'}${rec.media.afterMismatch ? ' (diagnostic: after mismatch)' : ''}`);
      console.log(`  close: ${rec.close.ack?.frame?.action ?? rec.close.ack?.error ?? 'none'} code=${rec.close.closeInfo?.code ?? '-'}`);
    } catch (e) {
      rec.fatal = { message: e.message, httpStatus: e.httpStatus ?? null, code: e.code ?? null, stack: String(e.stack ?? '').split('\n').slice(0, 4).join('\n') };
      rec.outcome = rec.outcome ?? 'fatal';
      console.log(`  FATAL ${e.message}`);
      try { rec.close = { ack: await closeSession(c, { timeoutMs: 3000 }).catch((err) => ({ error: err.message })), closeInfo: c.closeInfo }; } catch { /* ignore */ }
    }
    out.variants.push(rec);
    // Breathe between sessions so the server releases the single concurrency slot.
    await new Promise((r) => setTimeout(r, 900));
  }
} catch (e) {
  fatal = { message: e.message, stack: String(e.stack ?? '').split('\n').slice(0, 6).join('\n') };
  console.log('FATAL(top)', e.message);
}

out.endedAt = nowIso();
out.fatal = fatal;
out.summary = out.variants.map((v) => ({
  id: v.id,
  user: v.user,
  outcome: v.outcome,
  matchedWithin10s: v.sessionUpdate?.matchedWithin10s ?? null,
  firstAckReason: v.sessionUpdate?.firstSessionUpdatedEval?.reason ?? v.sessionUpdate?.firstSessionUpdatedEval?.branch ?? null,
  frames: (v.frames ?? []).map((f) => `${f.dtMs}ms:${f.action}${f.ackEval ? (f.ackEval.matched ? '(match)' : `(no-match:${f.ackEval.reason})`) : ''}${f.data?.error ? `(error=${JSON.stringify(f.data.error).slice(0, 90)})` : ''}`),
  media: v.media ? (v.media.matched ? `media.configured@${v.media.matched.dtMs}ms rate=${v.media.matched.outputSampleRate}` : v.media.error ? `error@${v.media.error.dtMs}ms` : 'none') : null,
  close: v.close?.ack?.frame?.action ?? v.close?.ack?.error ?? null,
}));

const artifact = saveArtifact(OUT_NAME, out);
out.artifactPath = artifact;
console.log('\n===== P10 SUMMARY =====');
for (const s of out.summary) {
  console.log(`${s.id.padEnd(30)} ${String(s.outcome).padEnd(62)} firstAck=${s.firstAckReason ?? '-'} frames=${s.frames.slice(0, 4).join(' , ') || '∅'} media=${s.media ?? '-'}`);
}
console.log('saved', artifact);
process.exit(0);
