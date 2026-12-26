// P10b — confirm the root cause through the plugin's OWN compiled MossConnection
// (dist/moss/connection.js, same code the installed plugin runs), not a replica.
//
// Runs three real configure() round-trips on fresh connections, serially:
//   A) full plugin configure (6 tools in registration order) -> expect code=timeout
//   B) same but tools:[dsh_sessions] (one tool)              -> expect success
//   C) same 6 tools sorted by name (server echo order)        -> expect success
// If A times out and C succeeds, the only failing condition is the client-side
// order-sensitive comparison in sessionUpdateAckMatches().
//
// SECURITY: the API key comes from lib.mjs getConfig() only. Logs captured here
// are scrubbed via MossConnection's logger messages + saveArtifact() redaction;
// the key is never printed or saved.
import { saveArtifact, nowIso, getConfig, redact, summarizeOutbound } from './lib.mjs';
import { MossConnection } from '../../dist/moss/connection.js';
import { buildInstructions, DEFAULT_STABLE_USER_ID, MOSS_DEFAULT_MODEL, MOSS_DEFAULT_URL } from '../../dist/manager.js';
import { foregroundToolSchemas } from '../../dist/sessions/tools.js';
import { DEFAULT_PROFILE } from '../../dist/types.js';

const cfg = getConfig();
const out = {
  probe: 'P10b',
  title: '用插件自身的 dist/moss/connection.js MossConnection 验证 configure 超时与工具顺序假设',
  startedAt: nowIso(),
  config: {
    url: MOSS_DEFAULT_URL,
    model: MOSS_DEFAULT_MODEL,
    userId: DEFAULT_STABLE_USER_ID,
    defaultOutputSampleRate: 24000,
    credentialSource: 'repo-root .env (never logged)',
  },
  patches: {},
  runs: [],
  summary: [],
};

const tools = foregroundToolSchemas();
const toolsSorted = [...tools].sort((a, b) => a.name.localeCompare(b.name, 'en'));
const instructions = buildInstructions({ ...DEFAULT_PROFILE });

function configureOptions(list, tag) {
  return {
    persona: { name: DEFAULT_PROFILE.personaName },
    instructions,
    tools: list,
    scenario: { preset: DEFAULT_PROFILE.scenarioPreset },
    replyLanguage: DEFAULT_PROFILE.replyLanguage,
    idleTimeoutS: DEFAULT_PROFILE.idleTimeoutS,
    wakePolicy: DEFAULT_PROFILE.wakePolicy,
    outputSampleRate: DEFAULT_PROFILE.outputSampleRate,
  };
}

const runs = [
  { id: 'A_full_registration_order', label: '插件原样：6 个工具按注册顺序', list: tools },
  { id: 'B_full_single_tool', label: '只发 1 个工具 [concertante_voice_sessions]', list: [tools[0]] },
  { id: 'C_full_sorted_tools', label: '6 个工具按名称字母序（= 服务端回显顺序）', list: toolsSorted },
];

out.patches = {
  registrationOrder: tools.map((t) => t.name),
  sortedOrder: toolsSorted.map((t) => t.name),
  instructions: { chars: Array.from(instructions).length, utf8Bytes: Buffer.byteLength(instructions) },
};

let fatal = null;
try {
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const opts = configureOptions(r.list, r.id);
    const rec = {
      id: r.id,
      label: r.label,
      sentTools: r.list.map((t) => t.name),
      sentSummary: summarizeOutbound({ action: 'session.update', session: { ...opts, tools: r.list } }),
      startedAt: nowIso(),
      frames: [],
      logs: [],
      attach: null,
      configure: null,
      close: null,
    };
    const t0 = Date.now();
    const logger = {
      debug: (message, meta) => { if (meta || /session|configure|ack|timed|attach/i.test(message)) rec.logs.push({ ms: Date.now() - t0, level: 'debug', message, meta: meta ? redact(meta, cfg.apiKey) : undefined }); },
      info: (message, meta) => rec.logs.push({ ms: Date.now() - t0, level: 'info', message, meta: meta ? redact(meta, cfg.apiKey) : undefined }),
      warn: (message, meta) => rec.logs.push({ ms: Date.now() - t0, level: 'warn', message, meta: meta ? redact(meta, cfg.apiKey) : undefined }),
      error: (message, meta) => rec.logs.push({ ms: Date.now() - t0, level: 'error', message, meta: meta ? redact(meta, cfg.apiKey) : undefined }),
    };
    const conn = new MossConnection({
      url: cfg.url,
      apiKey: cfg.apiKey,
      userId: DEFAULT_STABLE_USER_ID,
      model: cfg.model,
      defaultOutputSampleRate: DEFAULT_PROFILE.outputSampleRate,
      logger,
    });
    conn.on('frame', (frame) => {
      rec.frames.push({ ms: Date.now() - t0, action: frame?.action ?? null, data: frame?.data ?? null });
    });
    conn.on('error', (err) => {
      rec.frames.push({ ms: Date.now() - t0, event: 'error', kind: err?.kind ?? null, code: err?.code ?? null, message: err?.message ?? null });
    });
    try {
      console.log(`\n[${r.id}] ${r.label}`);
      const tAttach = Date.now();
      const info = await conn.connect(undefined);
      rec.attach = { ms: Date.now() - tAttach, info };
      console.log(`  attached session=${info.sessionId} delegation=${info.delegation} actualModelId=${info.actualModelId} (${rec.attach.ms}ms)`);
      const tConf = Date.now();
      try {
        const result = await conn.configure(opts);
        rec.configure = { ok: true, ms: Date.now() - tConf, result };
        console.log(`  configure OK in ${rec.configure.ms}ms sessionUpdated=${JSON.stringify(result.sessionUpdated)} outputSampleRate=${result.media?.outputSampleRate}`);
      } catch (e) {
        rec.configure = {
          ok: false,
          ms: Date.now() - tConf,
          name: e?.name ?? null,
          code: e?.code ?? null,
          message: e?.message ?? String(e),
          info: e?.info ? redact(e.info, cfg.apiKey) : null,
          raw: e?.raw !== undefined ? redact(e.raw, cfg.apiKey) : null,
        };
        console.log(`  configure FAILED in ${rec.configure.ms}ms name=${rec.configure.name} code=${rec.configure.code} message=${rec.configure.message}`);
      }
    } catch (e) {
      rec.fatal = { ms: Date.now() - t0, name: e?.name ?? null, code: e?.code ?? null, message: e?.message ?? String(e) };
      console.log(`  FATAL ${rec.fatal.code} ${rec.fatal.message}`);
    }
    // Record the wire frames that arrived around configure, then close gracefully.
    const framesAtEnd = rec.frames.length;
    rec.frameTimeline = rec.frames.map((f) => `${f.ms}ms:${f.event ? `event(${f.kind}/${f.code})` : f.action}${f.event ? '' : ' ' + JSON.stringify(f.data).slice(0, 260)}`);
    try {
      await conn.close();
      rec.close = { lastAttach: conn.lastAttach ?? null, state: conn.state ?? null };
    } catch (e) {
      rec.close = { error: e?.message ?? String(e), state: conn.state ?? null };
    }
    rec.endedAt = nowIso();
    out.runs.push(rec);
    console.log(`  frames(${framesAtEnd}): ${rec.frameTimeline.slice(0, 6).join(' | ')}`);
    // Wait for the concurrency slot to release so the next fresh connect is not 429.
    await new Promise((res) => setTimeout(res, 3000));
  }
} catch (e) {
  fatal = { message: e?.message ?? String(e), stack: String(e?.stack ?? '').split('\n').slice(0, 6).join('\n') };
  console.log('FATAL(top)', fatal.message);
}
out.endedAt = nowIso();
out.fatal = fatal;
out.summary = out.runs.map((r) => ({
  id: r.id,
  sentTools: r.sentTools,
  attach: r.attach ? { sessionId: r.attach.info.sessionId, ms: r.attach.ms } : null,
  configureOk: r.configure?.ok ?? null,
  configureMs: r.configure?.ms ?? null,
  configureCode: r.configure?.code ?? null,
  configureMessage: r.configure?.message ?? null,
  echo: (r.frames.find((f) => f.action === 'session.updated')?.data ?? null),
  media: r.configure?.result?.media ?? null,
}));

const path = saveArtifact('p10b-plugin-class', out);
console.log('\n===== P10b SUMMARY =====');
for (const s of out.summary) {
  console.log(`${s.id}: configureOk=${s.configureOk} code=${s.configureCode} ms=${s.configureMs} msg=${s.configureMessage ?? '-'} echo=${JSON.stringify(s.echo)}`);
}
console.log('saved', path);
process.exit(0);
