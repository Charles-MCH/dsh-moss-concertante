// Inbound MOSS announcement entry (`moss_announce`): DSH tool + bounded,
// independently persisted queue + replay after a call is attached/configured.
//
// Unit coverage uses fake ports, an injectable clock and a temp dir; the last
// two tests wire the real plugin entry / manager against the mock DSH + MOSS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createMockDsh, delay, waitUntil } from './helpers/mock-dsh.mjs';
import { startMockMoss } from './helpers/mock-moss-server.mjs';

const indexMod = await import('../src/index.ts');
const { GlobalVoiceManager } = await import('../src/manager.ts');
const {
  AnnounceService,
  AnnounceError,
  ANNOUNCE_AUDIT_MESSAGE,
  ANNOUNCE_CANCELLED_MESSAGE,
  ANNOUNCE_DEDUPE_KEY_MAX_CHARS,
  ANNOUNCE_DEDUPE_WINDOW_MS,
  ANNOUNCE_DISPOSED_MESSAGE,
  ANNOUNCE_DUPLICATE_MESSAGE,
  ANNOUNCE_GLOBAL_INTERVAL_MS,
  ANNOUNCE_INVALID_ARGS_MESSAGE,
  ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE,
  ANNOUNCE_INVALID_EXTRA_MESSAGE,
  ANNOUNCE_INVALID_TEXT_MESSAGE,
  ANNOUNCE_INVALID_URGENT_MESSAGE,
  ANNOUNCE_MAX_QUEUED,
  ANNOUNCE_MAX_REPLAY_PER_SCAN,
  ANNOUNCE_MAX_REPLAY_TRIES,
  ANNOUNCE_NOT_READY_MESSAGE,
  ANNOUNCE_NOT_WHITELISTED_MESSAGE,
  ANNOUNCE_PER_SESSION_INTERVAL_MS,
  ANNOUNCE_PERSIST_FAILED_MESSAGE,
  ANNOUNCE_QUEUE_READ_FAILED_MESSAGE,
  ANNOUNCE_QUEUE_TEXT_MAX_CHARS,
  ANNOUNCE_QUEUED_MESSAGE,
  ANNOUNCE_RATE_LIMITED_MESSAGE,
  ANNOUNCE_SCRUB_FAILED_MESSAGE,
  ANNOUNCE_SENT_MESSAGE,
  ANNOUNCE_SPOKEN_TEXT_MAX_CHARS,
  ANNOUNCE_TEXT_INPUT_MAX_CHARS,
  ANNOUNCE_TRUNCATION_SUFFIX,
  ANNOUNCE_TTL_MS,
  announceDedupeScopeKey,
  normalizeLoadedRecord,
  parseAnnounceArgs,
  truncateAnnounceText,
} = await import('../src/announce/service.ts');
const {
  AnnounceFileStore,
  ANNOUNCE_QUEUE_FILE,
  ANNOUNCE_STORE_VERSION,
} = await import('../src/announce/store.ts');
const {
  createMossAnnounceTool,
  announceCallerSessionId,
  MOSS_ANNOUNCE_DESCRIPTION,
  MOSS_ANNOUNCE_TOOL_NAME,
} = await import('../src/announce/tool.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE, DEFAULT_SETTINGS } = await import('../src/types.ts');

const API_KEY = 'sk-test-announce-moss-key-123456';
const T0 = 1_800_000_000_000;
const PREFIX_S1 = '来自会话「日报会话」：';

const FAST_TIMING = {
  heartbeatIntervalMs: 0,
  heartbeatTimeoutMs: 500,
  connectTimeoutMs: 3000,
  attachTimeoutMs: 3000,
  configureTimeoutMs: 3000,
  voiceTimeoutMs: 1500,
  appendAckTimeoutMs: 2000,
  toolOutputTimeoutMs: 2000,
  closeTimeoutMs: 1000,
  initialBackoffMs: 50,
  maxBackoffMs: 200,
  maxRateLimitBackoffMs: 200,
  attachRejectGraceMs: 50,
};

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  waitTimeoutMs: 500,
};

/* -------------------------------------------------------------------------- */
/* Harnesses                                                                  */
/* -------------------------------------------------------------------------- */

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-announce-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fileExists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function execFor(id, signal) {
  return { agent: id === undefined ? undefined : { id }, signal: signal ?? new AbortController().signal };
}

/**
 * Fake ports + fake clock + temp dir. `state.attached` gates the call,
 * `state.sendResult` is what sendCommentary returns, `state.sent` records only
 * successful sends while `state.attempts` records every send attempt.
 */
function makeHarness(dir, overrides = {}) {
  const logs = [];
  const make = (level) => (message, meta) => logs.push({ level, message, meta });
  const state = {
    clock: overrides.clock ?? T0,
    attached: overrides.attached ?? true,
    sendResult: true,
    sendThrows: false,
    failPredicate: null,
    ensureReadyImpl: overrides.ensureReady ?? (async () => true),
    ensureReadyCalls: 0,
    whitelistCalls: 0,
    whitelist: new Set(overrides.whitelist ?? ['s1', 's2', 's3']),
    titles: new Map(Object.entries(overrides.titles ?? { s1: '日报会话', s2: '结果会话', s3: '第三会话' })),
    scrub: overrides.scrub ?? ((text) => text.split('SECRET-TOKEN').join('<redacted>')),
    attempts: [],
    sent: [],
  };
  let titleResolver = overrides.titleResolver;
  const ports = {
    ensureReady: async () => {
      state.ensureReadyCalls += 1;
      try {
        return (await state.ensureReadyImpl()) === true;
      } catch {
        return false;
      }
    },
    isCallAttached: () => state.attached,
    sendCommentary: (text) => {
      state.attempts.push(text);
      if (typeof state.failPredicate === 'function' && state.failPredicate(text) === true) return false;
      if (state.sendThrows) throw new Error('send failed');
      if (!state.sendResult) return false;
      state.sent.push(text);
      return true;
    },
    isWhitelisted: (id) => {
      state.whitelistCalls += 1;
      return state.whitelist.has(id);
    },
    resolveSessionTitle: (id) => (titleResolver ? titleResolver(id) : state.titles.get(id)),
    scrub: (text) => state.scrub(text),
    now: () => state.clock,
    logger: { debug: make('debug'), info: make('info'), warn: make('warn') },
  };
  const store = overrides.store ?? new AnnounceFileStore({ dataDir: dir });
  const service = new AnnounceService(ports, store);
  const tool = createMossAnnounceTool(service);
  return {
    service,
    tool,
    ports,
    store,
    state,
    logs,
    announce: (args, sessionId = 's1', signal) => service.announce(sessionId, args, signal),
    tick(ms) {
      state.clock += ms;
    },
    setTitleResolver(fn) {
      titleResolver = fn;
    },
    async queueFile() {
      return JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
    },
    async readQueue() {
      return (await new AnnounceFileStore({ dataDir: dir }).load()).entries;
    },
  };
}

function queuedRecord(overrides = {}) {
  return {
    id: overrides.id ?? 'ann_seed_0',
    eventId: overrides.eventId ?? 'evt_seed_0',
    sessionId: overrides.sessionId ?? 's1',
    sessionTitle: overrides.sessionTitle ?? '日报会话',
    text: overrides.text ?? '来自会话「日报会话」：补播消息',
    urgent: overrides.urgent ?? false,
    createdAt: overrides.createdAt ?? T0,
    expiresAt: overrides.expiresAt ?? T0 + ANNOUNCE_TTL_MS,
    status: overrides.status ?? 'queued',
    tries: overrides.tries ?? 0,
  };
}

/**
 * Real AnnounceFileStore wrapped with fault injection:
 * `ctl.failNextSave` fails that many upcoming saves; `ctl.failOnSave(saveIndex,
 * records)` fails a chosen 1-based save call; `ctl.loadShouldFail` makes reads
 * throw (non-ENOENT).
 */
function makeFlakyStore(dir) {
  const real = new AnnounceFileStore({ dataDir: dir });
  const ctl = { saves: 0, failNextSave: 0, failOnSave: null, loadShouldFail: false };
  const store = {
    dataDir: dir,
    async load() {
      if (ctl.loadShouldFail) throw new Error('injected read failure');
      return real.load();
    },
    async save(records) {
      ctl.saves += 1;
      if (ctl.failNextSave > 0) {
        ctl.failNextSave -= 1;
        throw new Error('injected save failure');
      }
      if (typeof ctl.failOnSave === 'function' && ctl.failOnSave(ctl.saves, records) === true) {
        throw new Error('injected save failure');
      }
      return real.save(records);
    },
  };
  return { ctl, store, real };
}

/* -------------------------------------------------------------------------- */
/* Tool shape                                                                 */
/* -------------------------------------------------------------------------- */

test('announce tool shape: DSH name contract, Chinese description, strict text/urgent/dedupeKey schema, canonical output', () => {
  const tool = createMossAnnounceTool({});
  assert.equal(tool.name, 'concertante_backend_announce');
  assert.equal(MOSS_ANNOUNCE_TOOL_NAME, 'concertante_backend_announce');
  assert.match(tool.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(tool.description, MOSS_ANNOUNCE_DESCRIPTION);
  for (const phrase of ['MOSS 语音前台', '口播', '定时提醒', '结果转达', '白名单', '不是给其他会话发消息', '不是任务派发']) {
    assert.ok(tool.description.includes(phrase), `description must mention: ${phrase}`);
  }
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['dedupeKey', 'text', 'urgent']);
  assert.deepEqual(tool.parameters.required, ['text']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.properties.text.type, 'string');
  assert.equal(tool.parameters.properties.text.minLength, 1);
  assert.equal(tool.parameters.properties.text.maxLength, 500);
  assert.equal(tool.parameters.properties.urgent.type, 'boolean');
  assert.equal(tool.parameters.properties.dedupeKey.type, 'string');
  assert.equal(tool.parameters.properties.dedupeKey.maxLength, 64);
  assert.equal(tool.parameters.properties.dedupeKey.maxLength, ANNOUNCE_DEDUPE_KEY_MAX_CHARS);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(tool.output.schema.type, 'object');
  assert.deepEqual(tool.output.schema.required, ['status', 'message']);
  assert.deepEqual(tool.output.schema.properties.status.enum, ['sent', 'queued']);
  const rendered = tool.output.render({}, { status: 'sent', message: ANNOUNCE_SENT_MESSAGE });
  assert.deepEqual(JSON.parse(rendered[0].text), { status: 'sent', message: ANNOUNCE_SENT_MESSAGE });
  // caller identity is exec.agent.id (the SessionId in DSH)
  assert.equal(announceCallerSessionId({ agent: { id: 'session-1' } }), 'session-1');
  assert.equal(announceCallerSessionId({ agent: { sessionId: 'session-1' } }), '');
  assert.equal(announceCallerSessionId({}), '');
  assert.equal(announceCallerSessionId(null), '');
});

test('announce pure helpers: parseAnnounceArgs + truncateAnnounceText are code-point safe', () => {
  assert.deepEqual(parseAnnounceArgs({ text: '  hi  ' }), { text: 'hi', urgent: false, dedupeKey: undefined });
  assert.deepEqual(parseAnnounceArgs({ text: 'hi', urgent: true, dedupeKey: ' k1 ' }), { text: 'hi', urgent: true, dedupeKey: 'k1' });
  assert.equal(parseAnnounceArgs({ text: '😀'.repeat(500) }).text.length, 1000, '500 code points are allowed even when >500 UTF-16 units');
  assert.throws(() => parseAnnounceArgs({ text: '😀'.repeat(501) }), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
  assert.throws(() => parseAnnounceArgs(null), { message: ANNOUNCE_INVALID_ARGS_MESSAGE });
  assert.throws(() => parseAnnounceArgs({ text: 'hi', extra: true }), { message: ANNOUNCE_INVALID_EXTRA_MESSAGE });
  assert.throws(() => parseAnnounceArgs({ text: 'hi', urgent: 1 }), { message: ANNOUNCE_INVALID_URGENT_MESSAGE });
  assert.throws(() => parseAnnounceArgs({ text: 'hi', dedupeKey: 'k'.repeat(65) }), { message: ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE });
  assert.throws(() => parseAnnounceArgs({ text: 'hi', dedupeKey: '   ' }), { message: ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE });
  assert.equal(parseAnnounceArgs({ text: 'ok', dedupeKey: 'k'.repeat(64) }).dedupeKey.length, 64);
  assert.equal(ANNOUNCE_TEXT_INPUT_MAX_CHARS, 500);
  assert.equal(ANNOUNCE_SPOKEN_TEXT_MAX_CHARS, 300);
  assert.equal(truncateAnnounceText('a'.repeat(300)), 'a'.repeat(300));
  const truncated = truncateAnnounceText('😀'.repeat(301));
  assert.equal(Array.from(truncated).length, 300);
  assert.equal(truncated, '😀'.repeat(294) + ANNOUNCE_TRUNCATION_SUFFIX);
  assert.equal(truncated.includes('\uFFFD'), false);
  assert.equal(truncated.endsWith('…（已截断）'), true);
});

/* -------------------------------------------------------------------------- */
/* Authorization                                                              */
/* -------------------------------------------------------------------------- */

test('announce authorization: only exec.agent.id in the owner whitelist may speak; refusal is fixed Chinese text and nothing else happens', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const outsiderText = '外部正文-不应出现-OUTSIDE-MARK';
    await assert.rejects(() => h.tool.execute({ text: outsiderText }, execFor('outsider')), (error) => {
      assert.ok(error instanceof AnnounceError);
      assert.equal(error.code, 'not-whitelisted');
      assert.equal(error.message, ANNOUNCE_NOT_WHITELISTED_MESSAGE);
      assert.equal(error.message, '当前会话不在 MOSS 白名单内，无法让 MOSS 口播');
      return true;
    });
    // missing agent / non-string id → same refusal
    await assert.rejects(() => h.tool.execute({ text: 'x' }, {}), { message: ANNOUNCE_NOT_WHITELISTED_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 'x' }, { agent: { id: 42 } }), { message: ANNOUNCE_NOT_WHITELISTED_MESSAGE });
    // authorization is checked before parameter validation
    await assert.rejects(() => h.tool.execute({ text: '' }, execFor('outsider')), { message: ANNOUNCE_NOT_WHITELISTED_MESSAGE });
    await assert.rejects(() => h.service.announce(undefined, { text: 'x' }), { message: ANNOUNCE_NOT_WHITELISTED_MESSAGE });
    assert.deepEqual(h.state.attempts, []);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false);
    assert.equal(JSON.stringify(h.logs).includes('OUTSIDE-MARK'), false);
    // whitelisted caller: the port receives exactly exec.agent.id
    const seen = [];
    h.ports.isWhitelisted = (id) => {
      seen.push(id);
      return id === 's1';
    };
    const ok = await h.tool.execute({ text: '正常通知' }, execFor('s1'));
    assert.deepEqual(ok, { status: 'sent', message: ANNOUNCE_SENT_MESSAGE });
    assert.deepEqual(seen, ['s1']);
    assert.deepEqual(h.state.sent, [PREFIX_S1 + '正常通知']);
  });
});

test('announce readiness gate: not ready → "MOSS 尚未就绪，请稍后再试" before authorization, nothing persisted/spoken, no rate or dedupe budget consumed; ready afterwards succeeds', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    h.state.ensureReadyImpl = async () => false;
    const bodyMark = '未就绪正文-NOTREADY-MARK';
    await assert.rejects(
      () => h.tool.execute({ text: `${bodyMark} SECRET-TOKEN`, dedupeKey: 'gate-key' }, execFor('s1')),
      (error) => {
        assert.ok(error instanceof AnnounceError);
        assert.equal(error.code, 'not-ready');
        assert.equal(error.message, 'MOSS 尚未就绪，请稍后再试');
        assert.equal(error.message, ANNOUNCE_NOT_READY_MESSAGE);
        return true;
      },
    );
    assert.equal(h.state.whitelistCalls, 0, 'not-ready must not authorize');
    assert.equal(h.state.ensureReadyCalls, 1);
    assert.deepEqual(h.state.attempts, []);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false, 'not-ready must not persist');
    assert.equal(JSON.stringify(h.logs).includes('NOTREADY-MARK'), false);
    assert.equal(JSON.stringify(h.logs).includes('SECRET-TOKEN'), false);
    assert.equal(h.logs.filter((entry) => entry.meta && entry.meta.outcome === 'not-ready').length, 1);
    // gate runs before authorization: a non-whitelisted caller also gets not-ready (isWhitelisted not consulted)
    await assert.rejects(() => h.tool.execute({ text: 'x' }, execFor('outsider')), { message: ANNOUNCE_NOT_READY_MESSAGE });
    assert.equal(h.state.whitelistCalls, 0);
    // a throwing gate is treated as not ready; raw errors are not logged or echoed
    h.state.ensureReadyImpl = async () => {
      throw new Error('credentials exploded RAW-READY-ERROR');
    };
    await assert.rejects(() => h.tool.execute({ text: 'x' }, execFor('s1')), { message: ANNOUNCE_NOT_READY_MESSAGE });
    assert.equal(JSON.stringify(h.logs).includes('RAW-READY-ERROR'), false);
    // flush is gated too: zero result, no send attempt
    h.state.ensureReadyImpl = async () => false;
    h.state.attached = true;
    assert.deepEqual(await h.service.flush(), { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
    // Ready again at the SAME clock (T0): the failed calls consumed neither the
    // rate-limit budget nor the dedupe key.
    h.state.ensureReadyImpl = async () => true;
    const ok = await h.tool.execute({ text: '就绪后的通知 SECRET-TOKEN', dedupeKey: 'gate-key' }, execFor('s1'));
    assert.equal(ok.status, 'sent');
    assert.deepEqual(h.state.sent, [`${PREFIX_S1}就绪后的通知 <redacted>`]);
    assert.equal(JSON.stringify(h.state.sent).includes('SECRET-TOKEN'), false);
    // dedupe was recorded only by the ready call: same key still duplicates after 5 s
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    await assert.rejects(
      () => h.tool.execute({ text: '再来一次', dedupeKey: 'gate-key' }, execFor('s1')),
      { message: ANNOUNCE_DUPLICATE_MESSAGE },
    );
    // queued record + not-ready: flush does not scan or send; ready → it replays
    h.state.attached = false;
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    await h.tool.execute({ text: '等待补播' }, execFor('s1'));
    h.state.attached = true;
    h.state.ensureReadyImpl = async () => false;
    const attemptsBefore = h.state.attempts.length;
    assert.deepEqual(await h.service.flush(), { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
    assert.equal(h.state.attempts.length, attemptsBefore, 'a not-ready flush must not send');
    h.state.ensureReadyImpl = async () => true;
    assert.equal((await h.service.flush()).delivered, 1);
    assert.equal(h.state.sent.at(-1), `${PREFIX_S1}等待补播`);
  });
});

/* -------------------------------------------------------------------------- */
/* Scrub + truncate + prefix                                                  */
/* -------------------------------------------------------------------------- */

test('announce pipeline: scrubbing replaces secrets before speaking; sent is removed from the queue; urgent/dedupeKey accepted; title falls back to the id prefix', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const result = await h.tool.execute({ text: '提醒：密钥 SECRET-TOKEN 不要外泄 🔑' }, execFor('s1'));
    assert.deepEqual(result, { status: 'sent', message: ANNOUNCE_SENT_MESSAGE });
    assert.deepEqual(h.state.sent, ['来自会话「日报会话」：提醒：密钥 <redacted> 不要外泄 🔑']);
    assert.equal(JSON.stringify(h.state.sent).includes('SECRET-TOKEN'), false);
    assert.equal(JSON.stringify(h.logs).includes('SECRET-TOKEN'), false);
    const sentFile = await h.queueFile();
    assert.equal(sentFile.version, ANNOUNCE_STORE_VERSION);
    assert.deepEqual(sentFile.records, [], 'a sent notification is removed from the queue');

    // title unavailable → first 8 code points of the id; no call → queued with urgent flag
    const longId = 'abcdefghijkl';
    h.state.whitelist.add(longId);
    h.state.titles.delete(longId);
    h.state.attached = false;
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    const queued = await h.tool.execute({ text: '无标题来源', urgent: true, dedupeKey: 'key-1' }, execFor(longId));
    assert.equal(queued.status, 'queued');
    assert.equal(queued.message, ANNOUNCE_QUEUED_MESSAGE);
    const file = await h.queueFile();
    assert.equal(file.records.length, 1);
    const record = file.records[0];
    assert.equal(record.sessionId, longId);
    assert.equal(record.sessionTitle, 'abcdefgh');
    assert.equal(record.text, '来自会话「abcdefgh」：无标题来源');
    assert.equal(record.urgent, true);
    assert.equal(record.createdAt, h.state.clock);
    assert.equal(record.expiresAt, h.state.clock + ANNOUNCE_TTL_MS);
    assert.equal(record.expiresAt - record.createdAt, 24 * 60 * 60 * 1000);
    assert.equal(record.status, 'queued');
    assert.equal(record.tries, 1);
  });
});

test('announce scrub failure: null / throw never speaks and returns the scrub error; a failed title scrub falls back to the id prefix', async () => {
  await withTempDir(async (dir) => {
    let h = makeHarness(dir, { scrub: (text) => (text.includes('FAIL') ? null : text) });
    await assert.rejects(() => h.tool.execute({ text: '会失败的通知 FAIL-MARK' }, execFor('s1')), (error) => {
      assert.equal(error.message, ANNOUNCE_SCRUB_FAILED_MESSAGE);
      assert.equal(error.code, 'scrub-failed');
      return true;
    });
    assert.deepEqual(h.state.attempts, []);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false);
    assert.equal(JSON.stringify(h.logs).includes('FAIL-MARK'), false);
    assert.equal(h.logs.some((entry) => entry.meta && entry.meta.outcome === 'scrub-failed'), true);

    h = makeHarness(dir, { scrub: () => { throw new Error('scrub exploded: RAW-ERROR-SECRET'); } });
    await assert.rejects(() => h.tool.execute({ text: '也不会口播' }, execFor('s1')), { message: ANNOUNCE_SCRUB_FAILED_MESSAGE });
    assert.deepEqual(h.state.attempts, []);
    assert.equal(JSON.stringify(h.logs).includes('RAW-ERROR-SECRET'), false, 'the raw scrub error must not be logged');

    // scrub returning an empty string is treated as failure (fail closed)
    h = makeHarness(dir, { scrub: () => '   ' });
    await assert.rejects(() => h.tool.execute({ text: '变成空白' }, execFor('s1')), { message: ANNOUNCE_SCRUB_FAILED_MESSAGE });
    assert.deepEqual(h.state.attempts, []);

    // title scrub failure → only the title is dropped; the body still speaks behind the id prefix
    h = makeHarness(dir, { scrub: (text) => (text === '坏标题' ? null : text) });
    h.state.titles.set('s1', '坏标题');
    const ok = await h.tool.execute({ text: '正文正常' }, execFor('s1'));
    assert.equal(ok.status, 'sent');
    assert.deepEqual(h.state.sent, ['来自会话「s1」：正文正常']);
  });
});

test('announce truncation: input is validated to 1–500 code points; after scrub the body is clamped to 300 code points incl. "…（已截断）"', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    // exactly 300 code points → untouched, no marker
    const exact = '字'.repeat(300);
    assert.equal((await h.tool.execute({ text: exact }, execFor('s1'))).status, 'sent');
    assert.equal(h.state.sent.at(-1), PREFIX_S1 + exact);
    // 301 → 294 code points + suffix = 300
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    assert.equal((await h.tool.execute({ text: '😀'.repeat(301) }, execFor('s1'))).status, 'sent');
    let spoken = h.state.sent.at(-1);
    let body = spoken.slice(PREFIX_S1.length);
    assert.equal(Array.from(body).length, 300);
    assert.equal(body, '😀'.repeat(294) + '…（已截断）');
    assert.equal(spoken.includes('\uFFFD'), false);
    // 500 code points (1000 UTF-16 units) accepted → clamped to 300
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    assert.equal((await h.tool.execute({ text: '😀'.repeat(500) }, execFor('s1'))).status, 'sent');
    spoken = h.state.sent.at(-1);
    body = spoken.slice(PREFIX_S1.length);
    assert.equal(Array.from(body).length, 300);
    assert.ok(body.endsWith('…（已截断）'));

    const sentBefore = h.state.sent.length;
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    // 501 code points → rejected (never truncated on input)
    await assert.rejects(() => h.tool.execute({ text: 'a'.repeat(501) }, execFor('s1')), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: '   ' }, execFor('s1')), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 42 }, execFor('s1')), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
    await assert.rejects(() => h.tool.execute({}, execFor('s1')), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 'ok', urgent: 'yes' }, execFor('s1')), { message: ANNOUNCE_INVALID_URGENT_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 'ok', dedupeKey: 'k'.repeat(65) }, execFor('s1')), { message: ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 'ok', dedupeKey: '' }, execFor('s1')), { message: ANNOUNCE_INVALID_DEDUPE_KEY_MESSAGE });
    await assert.rejects(() => h.tool.execute({ text: 'ok', to: 'other-session' }, execFor('s1')), { message: ANNOUNCE_INVALID_EXTRA_MESSAGE });
    assert.equal(h.state.sent.length, sentBefore);
    // Parameter validation happens before rate limit / dedupe: all those rejects consumed neither budget nor key.
    const ok = await h.tool.execute({ text: '仍然可以发送', dedupeKey: 'not-consumed' }, execFor('s1'));
    assert.equal(ok.status, 'sent');
    assert.equal(h.state.sent.at(-1), PREFIX_S1 + '仍然可以发送');
  });
});

/* -------------------------------------------------------------------------- */
/* Rate limit + dedupe                                                        */
/* -------------------------------------------------------------------------- */

test('announce rate limits: per session 5 s and global 2 s; rejected calls do not send, persist, or consume the other budget', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const send = (id, text) => h.tool.execute({ text }, execFor(id));
    assert.equal(ANNOUNCE_PER_SESSION_INTERVAL_MS, 5000);
    assert.equal(ANNOUNCE_GLOBAL_INTERVAL_MS, 2000);
    assert.equal((await send('s1', '一')).status, 'sent');
    h.tick(1999);
    await assert.rejects(() => send('s2', '二'), (error) => {
      assert.equal(error.message, '发送太频繁，请稍后再试');
      assert.equal(error.message, ANNOUNCE_RATE_LIMITED_MESSAGE);
      assert.equal(error.code, 'rate-limited');
      return true;
    });
    assert.equal(h.state.sent.length, 1);
    assert.equal(h.state.attempts.length, 1);
    h.tick(1); // t0 + 2000: global window elapsed; s2's rejected call recorded no timestamp
    assert.equal((await send('s2', '二')).status, 'sent');
    assert.equal(h.state.sent.length, 2);
    h.tick(1000); // t0 + 3000
    await assert.rejects(() => send('s1', '三'), { message: ANNOUNCE_RATE_LIMITED_MESSAGE }); // only 3000 ms since s1's send
    h.tick(2000); // t0 + 5000: s1 window elapsed; global last was t0 + 2000
    assert.equal((await send('s1', '三')).status, 'sent');
    assert.equal(h.state.sent.at(-1), PREFIX_S1 + '三');
    assert.equal(h.state.sent.length, 3);
    // A brand-new session is still blocked by the global 2 s window right after an accepted send.
    await assert.rejects(() => send('s3', '四'), { message: ANNOUNCE_RATE_LIMITED_MESSAGE });
    assert.equal(h.state.sent.length, 3);
    h.tick(ANNOUNCE_GLOBAL_INTERVAL_MS);
    assert.equal((await send('s3', '四')).status, 'sent');
    // All accepted sends were delivered immediately → the queue is empty; rejected attempts persisted nothing.
    assert.deepEqual((await h.queueFile()).records, []);
    const outcomes = h.logs.map((entry) => entry.meta && entry.meta.outcome);
    assert.equal(outcomes.filter((outcome) => outcome === 'rate-limited').length, 3);
  });
});

test('announce dedupe: same session + same dedupeKey within 10 minutes → "已发送过相同通知"; dedupe is per-session (another session reusing the key is unaffected); usable again after the window', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    assert.equal(ANNOUNCE_DEDUPE_WINDOW_MS, 10 * 60 * 1000);
    assert.equal(announceDedupeScopeKey('s1', 'water-1'), 's1\u0000water-1');
    assert.equal((await h.tool.execute({ text: '提醒喝水', dedupeKey: 'water-1' }, execFor('s1'))).status, 'sent');
    h.tick(5000);
    await assert.rejects(() => h.tool.execute({ text: '提醒喝水', dedupeKey: 'water-1' }, execFor('s1')), (error) => {
      assert.equal(error.message, '已发送过相同通知');
      assert.equal(error.message, ANNOUNCE_DUPLICATE_MESSAGE);
      assert.equal(error.code, 'duplicate');
      return true;
    });
    assert.equal(h.state.sent.length, 1);
    h.tick(5000);
    // per-session scope: another whitelisted session reusing the same generic key is NOT deduped
    const otherSession = await h.tool.execute({ text: '别的正文', dedupeKey: 'water-1' }, execFor('s2'));
    assert.equal(otherSession.status, 'sent');
    assert.equal(h.state.sent.at(-1), '来自会话「结果会话」：别的正文');
    assert.equal(h.state.sent.length, 2);
    // …while the first session's own key is still deduped within its window (checked below at t0 + 599999)
    // a different key goes through
    h.tick(5000);
    assert.equal((await h.tool.execute({ text: '另一条', dedupeKey: 'water-2' }, execFor('s1'))).status, 'sent');
    const clockAfterSecond = h.state.clock; // t0 + 15000
    // just before the window edge (t0 + 599999): still duplicate
    h.tick(T0 + ANNOUNCE_DEDUPE_WINDOW_MS - 1 - clockAfterSecond);
    await assert.rejects(() => h.tool.execute({ text: '提醒喝水', dedupeKey: 'water-1' }, execFor('s1')), { message: ANNOUNCE_DUPLICATE_MESSAGE });
    // rate limit is checked before dedupe: the duplicate attempt passed the limiter, so wait 5 s before retrying
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    assert.ok(h.state.clock - T0 >= ANNOUNCE_DEDUPE_WINDOW_MS);
    assert.equal((await h.tool.execute({ text: '提醒喝水-窗口后', dedupeKey: 'water-1' }, execFor('s1'))).status, 'sent');
    assert.equal(h.state.sent.at(-1), PREFIX_S1 + '提醒喝水-窗口后');
    // no dedupeKey → identical texts are never deduped
    h.tick(5000);
    assert.equal((await h.tool.execute({ text: '重复但无 key' }, execFor('s1'))).status, 'sent');
    h.tick(5000);
    assert.equal((await h.tool.execute({ text: '重复但无 key' }, execFor('s1'))).status, 'sent');
    assert.equal(h.state.sent.filter((text) => text.endsWith('重复但无 key')).length, 2);
  });
});

/* -------------------------------------------------------------------------- */
/* Queue + delivery                                                           */
/* -------------------------------------------------------------------------- */

test('announce without a call: persisted queued record with full shape and TTL 24 h, tries+1; no timer; flush delivers once and removes it', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir, { attached: false });
    const res = await h.tool.execute({ text: '记得交报告', urgent: true }, execFor('s1'));
    assert.deepEqual(res, { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE });
    assert.deepEqual(h.state.attempts, []);
    assert.deepEqual(h.state.sent, []);
    const file = await h.queueFile();
    assert.equal(file.version, 1);
    assert.equal(file.records.length, 1);
    const record = file.records[0];
    assert.deepEqual(
      Object.keys(record).sort(),
      ['createdAt', 'eventId', 'expiresAt', 'id', 'sessionId', 'sessionTitle', 'status', 'text', 'tries', 'urgent'],
    );
    assert.match(record.id, /^ann_[0-9a-f-]+$/);
    assert.match(record.eventId, /^evt_[0-9a-f-]+$/);
    assert.equal(record.sessionId, 's1');
    assert.equal(record.sessionTitle, '日报会话');
    assert.equal(record.text, PREFIX_S1 + '记得交报告');
    assert.equal(record.urgent, true);
    assert.equal(record.createdAt, T0);
    assert.equal(record.expiresAt, T0 + ANNOUNCE_TTL_MS);
    assert.equal(record.expiresAt, T0 + 24 * 60 * 60 * 1000);
    assert.equal(record.status, 'queued');
    assert.equal(record.tries, 1);
    // no background retry/polling: becoming attached alone sends nothing
    h.state.attached = true;
    await delay(50);
    assert.deepEqual(h.state.attempts, []);
    // replay is explicit (the manager calls it after a call is attached + configured)
    const flushed = await h.service.flush();
    assert.deepEqual(flushed, { delivered: 1, expired: 0, remaining: 0, attempts: 1 });
    assert.deepEqual(h.state.sent, [PREFIX_S1 + '记得交报告']);
    assert.deepEqual((await h.queueFile()).records, []);
    assert.deepEqual(await h.service.flush(), { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
  });
});

test('announce delivery refusal: sendCommentary false/throw keeps the record queued with tries+1 (no retry storm); a later replay succeeds', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    h.state.sendResult = false;
    const res = await h.tool.execute({ text: '结果已出' }, execFor('s1'));
    assert.deepEqual(res, { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE });
    assert.equal(h.state.attempts.length, 1);
    let record = (await h.queueFile()).records[0];
    assert.equal(record.status, 'queued');
    assert.equal(record.tries, 1);
    await delay(50);
    assert.equal(h.state.attempts.length, 1, 'no automatic retry');
    // replay while still refusing: one attempt, tries+1, stays queued
    const flushed1 = await h.service.flush();
    assert.equal(flushed1.delivered, 0);
    assert.equal(flushed1.attempts, 1);
    assert.equal(flushed1.remaining, 1);
    assert.equal(h.state.attempts.length, 2);
    record = (await h.queueFile()).records[0];
    assert.equal(record.tries, 2);
    assert.equal(record.status, 'queued');
    // sendCommentary throwing is treated like false: still queued, no crash
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    h.state.sendResult = true;
    h.state.sendThrows = true;
    const second = await h.tool.execute({ text: '第二条' }, execFor('s1'));
    assert.equal(second.status, 'queued');
    const queued = (await h.queueFile()).records;
    assert.equal(queued.length, 2);
    assert.equal(queued[1].tries, 1);
    assert.equal(queued[1].status, 'queued');
    // now replay in createdAt order; both succeed and the queue is emptied
    h.state.sendThrows = false;
    const flushed2 = await h.service.flush();
    assert.deepEqual(flushed2, { delivered: 2, expired: 0, remaining: 0, attempts: 2 });
    assert.deepEqual(
      h.state.sent.map((text) => text.slice(PREFIX_S1.length)),
      ['结果已出', '第二条'],
    );
    assert.deepEqual((await h.queueFile()).records, []);
  });
});

test('announce replay: createdAt order, at most 5 per scan, expired dropped at load before sending; the rest wait for the next call', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    assert.equal(ANNOUNCE_MAX_REPLAY_PER_SCAN, 5);
    const expired = queuedRecord({
      id: 'ann_expired',
      eventId: 'evt_expired',
      createdAt: T0 - 30 * 60 * 60 * 1000,
      expiresAt: T0 - 1000,
      text: '来自会话「日报会话」：过期的不播',
      tries: 2,
    });
    const valid = [];
    for (let i = 1; i <= 7; i += 1) {
      valid.push(queuedRecord({
        id: `ann_${i}`,
        eventId: `evt_${i}`,
        createdAt: T0 - 60_000 + i,
        expiresAt: T0 + 60 * 60 * 1000,
        text: `来自会话「日报会话」：补播-${i}`,
      }));
    }
    // Persist intentionally out of createdAt order (and with the expired record in the middle).
    const store = new AnnounceFileStore({ dataDir: dir });
    await store.save([valid[6], valid[5], valid[4], valid[0], expired, valid[3], valid[2], valid[1]]);

    const flushed1 = await h.service.flush();
    // Load-time validation now drops the already-expired record (dropped-invalid),
    // so the scan itself has nothing left to expire.
    assert.deepEqual(flushed1, { delivered: 5, expired: 0, remaining: 2, attempts: 5 });
    assert.deepEqual(
      h.state.sent.map((text) => text.slice(PREFIX_S1.length)),
      ['补播-1', '补播-2', '补播-3', '补播-4', '补播-5'],
    );
    assert.equal(h.state.attempts.length, 5, 'the 6th queued record is not attempted in this scan');
    assert.equal(h.state.sent.some((text) => text.includes('过期的不播')), false);
    let file = await h.queueFile();
    assert.deepEqual(file.records.map((record) => record.id), ['ann_6', 'ann_7']);
    assert.equal(file.records.every((record) => record.status === 'queued' && record.tries === 0), true);
    const outcomes = h.logs.map((entry) => entry.meta && entry.meta.outcome);
    const droppedLog = h.logs.find((entry) => entry.meta && entry.meta.outcome === 'dropped-invalid');
    assert.ok(droppedLog, 'an already-expired persisted record is dropped at load');
    assert.equal(droppedLog.meta.id, 'ann_expired');
    assert.equal(droppedLog.meta.status, 'failed');
    assert.equal(droppedLog.meta.tries, 2);
    assert.equal(outcomes.filter((outcome) => outcome === 'dropped-invalid').length, 1);
    assert.equal(outcomes.filter((outcome) => outcome === 'expired').length, 0);
    assert.equal(outcomes.filter((outcome) => outcome === 'replayed').length, 5);

    // The next call (another explicit flush) delivers the remaining two in order.
    const flushed2 = await h.service.flush();
    assert.deepEqual(flushed2, { delivered: 2, expired: 0, remaining: 0, attempts: 2 });
    assert.deepEqual(
      h.state.sent.slice(5).map((text) => text.slice(PREFIX_S1.length)),
      ['补播-6', '补播-7'],
    );
    file = await h.queueFile();
    assert.deepEqual(file.records, []);
  });
});

test('announce replay stops at the first refused send and at detachment; remaining records keep their order and tries', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const seeds = [1, 2, 3].map((i) => queuedRecord({
      id: `ann_${i}`,
      eventId: `evt_${i}`,
      createdAt: T0 + i,
      expiresAt: T0 + 60 * 60 * 1000,
      text: `来自会话「日报会话」：补播-${i}`,
      tries: i === 1 ? 0 : 5,
    }));
    await new AnnounceFileStore({ dataDir: dir }).save(seeds);
    // 1st send refused → the scan stops; later records are untouched.
    h.state.sendResult = false;
    const refused = await h.service.flush();
    assert.deepEqual(refused, { delivered: 0, expired: 0, remaining: 3, attempts: 1 });
    assert.equal(h.state.attempts.length, 1);
    let file = await h.queueFile();
    assert.deepEqual(file.records.map((record) => record.id), ['ann_1', 'ann_2', 'ann_3']);
    assert.deepEqual(file.records.map((record) => record.tries), [1, 5, 5]);

    // 2nd scan: first send succeeds, then the call detaches → stop, record 1 removed, 2/3 untouched.
    h.state.sendResult = true;
    let sends = 0;
    const originalSend = h.ports.sendCommentary;
    h.ports.sendCommentary = (text) => {
      const ok = originalSend(text);
      sends += 1;
      if (sends === 1) h.state.attached = false;
      return ok;
    };
    const detached = await h.service.flush();
    assert.deepEqual(detached, { delivered: 1, expired: 0, remaining: 2, attempts: 1 });
    file = await h.queueFile();
    assert.deepEqual(file.records.map((record) => record.id), ['ann_2', 'ann_3']);
    assert.deepEqual(file.records.map((record) => record.tries), [5, 5]);

    // 3rd scan (re-attached): the remaining two go out in order.
    h.ports.sendCommentary = originalSend;
    h.state.attached = true;
    const final = await h.service.flush();
    assert.deepEqual(final, { delivered: 2, expired: 0, remaining: 0, attempts: 2 });
    assert.deepEqual(
      h.state.sent.map((text) => text.slice(PREFIX_S1.length)),
      ['补播-1', '补播-2', '补播-3'],
    );
  });
});

test('announce queue cap: at most 50 queued records are kept; the oldest are dropped first', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir, { attached: false });
    assert.equal(ANNOUNCE_MAX_QUEUED, 50);
    for (let i = 0; i < 55; i += 1) {
      if (i > 0) h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
      const res = await h.tool.execute({ text: `排队-${i}`, dedupeKey: `k-${i}`, urgent: i === 54 }, execFor('s1'));
      assert.equal(res.status, 'queued');
    }
    const file = await h.queueFile();
    assert.equal(file.records.length, 50);
    assert.deepEqual(
      file.records.map((record) => record.text),
      Array.from({ length: 50 }, (_, j) => `${PREFIX_S1}排队-${5 + j}`),
    );
    for (let j = 1; j < file.records.length; j += 1) {
      assert.ok(file.records[j].createdAt >= file.records[j - 1].createdAt);
    }
    assert.equal(new Set(file.records.map((record) => record.id)).size, 50, 'each queued record keeps a unique id');
    assert.equal(file.records.at(-1).text, `${PREFIX_S1}排队-54`);
    assert.equal(file.records.at(-1).urgent, true);
    assert.equal(file.records.every((record) => record.status === 'queued' && record.tries === 1), true);
    // The 5 oldest were evicted with metadata-only diagnostics.
    const evicted = h.logs.filter((entry) => entry.meta && entry.meta.outcome === 'evicted');
    assert.equal(evicted.length, 5);
    for (const entry of evicted) {
      assert.equal(entry.meta.status, 'failed');
      assert.equal(typeof entry.meta.chars, 'number');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Medium-2: failed post-send persistence is retried (dirty flag)             */
/* -------------------------------------------------------------------------- */

test('announce persist retry (immediate send): a failed removal save keeps the sent record out of memory, sets needsPersist, is retried by the next announce, and a fresh instance never replays the spoken text', async () => {
  await withTempDir(async (dir) => {
    const { ctl, store } = makeFlakyStore(dir);
    const h = makeHarness(dir, { store });
    // save #1 = initial enqueue; save #2 = post-send removal → inject the failure there
    ctl.failOnSave = (index) => index === 2;
    const first = await h.tool.execute({ text: '已口播-A' }, execFor('s1'));
    assert.equal(first.status, 'sent');
    assert.deepEqual(h.state.sent, [PREFIX_S1 + '已口播-A']);
    assert.equal(h.service.needsPersist, true, 'the dirty flag is set when the removal save fails');
    let disk = await h.queueFile();
    assert.deepEqual(disk.records.map((record) => record.text), [PREFIX_S1 + '已口播-A'], 'disk is stale and still lists the spoken record');
    // A retry that also fails keeps the dirty flag, never re-sends, and never reloads the stale disk copy.
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    ctl.failNextSave = 1;
    const failedFlush = await h.service.flush();
    assert.deepEqual(failedFlush, { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
    assert.equal(h.service.needsPersist, true, 'dirty flag stays set while the retry keeps failing');
    assert.equal(h.state.attempts.length, 1, 'the already-spoken record is not sent again');
    // The next announce() first retries the pending write, then queues the new notification.
    ctl.failOnSave = null;
    h.state.attached = false;
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    const second = await h.tool.execute({ text: '待播-B' }, execFor('s1'));
    assert.equal(second.status, 'queued');
    assert.equal(h.service.needsPersist, false, 'dirty flag cleared after the retry succeeded');
    disk = await h.queueFile();
    assert.deepEqual(disk.records.map((record) => record.text), [PREFIX_S1 + '待播-B'], 'the stale sent record was removed from disk');
    // A fresh instance over the same file replays only B — never the already-spoken A.
    const fresh = makeHarness(dir);
    const flushed = await fresh.service.flush();
    assert.equal(flushed.delivered, 1);
    assert.deepEqual(fresh.state.sent, [PREFIX_S1 + '待播-B']);
  });
});

test('announce persist retry (replay): a failed post-replay save keeps the sent records out of memory, the next flush retries first and replays nothing, and a fresh instance sees an empty queue', async () => {
  await withTempDir(async (dir) => {
    const { ctl, store } = makeFlakyStore(dir);
    const seeds = [1, 2].map((i) => queuedRecord({
      id: `ann_r${i}`,
      eventId: `evt_r${i}`,
      createdAt: T0 + i,
      expiresAt: T0 + 60 * 60 * 1000,
      text: `${PREFIX_S1}补播-${i}`,
    }));
    await new AnnounceFileStore({ dataDir: dir }).save(seeds);
    const h = makeHarness(dir, { store });
    // The first (and only) save of this scan is the post-replay deletion → fail it.
    ctl.failOnSave = (index) => index === 1;
    h.state.attached = true;
    const flushed = await h.service.flush();
    assert.deepEqual(flushed, { delivered: 2, expired: 0, remaining: 0, attempts: 2 });
    assert.deepEqual(h.state.sent.map((text) => text.slice(PREFIX_S1.length)), ['补播-1', '补播-2']);
    assert.equal(h.service.needsPersist, true);
    assert.equal((await h.queueFile()).records.length, 2, 'disk still lists the already-spoken records as queued');
    // The following flush retries the pending write first and then finds nothing to send.
    ctl.failOnSave = null;
    const flushedAgain = await h.service.flush();
    assert.deepEqual(flushedAgain, { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
    assert.equal(h.service.needsPersist, false, 'dirty flag cleared by the successful retry');
    assert.equal(h.state.attempts.length, 2, 'the already-spoken records are not sent again');
    assert.deepEqual((await h.queueFile()).records, []);
    const fresh = makeHarness(dir);
    assert.equal((await fresh.service.flush()).attempts, 0);
    assert.deepEqual(fresh.state.attempts, []);
  });
});

test('announce persist retry: dispose performs one final best-effort save of the dirty in-memory queue so the next load does not replay already-spoken records', async () => {
  await withTempDir(async (dir) => {
    const { ctl, store } = makeFlakyStore(dir);
    const seeds = [1, 2].map((i) => queuedRecord({
      id: `ann_d${i}`,
      eventId: `evt_d${i}`,
      createdAt: T0 + i,
      expiresAt: T0 + 60 * 60 * 1000,
      text: `${PREFIX_S1}补播-${i}`,
    }));
    await new AnnounceFileStore({ dataDir: dir }).save(seeds);
    const h = makeHarness(dir, { store });
    ctl.failOnSave = (index) => index === 1;
    h.state.attached = true;
    const flushed = await h.service.flush();
    assert.equal(flushed.delivered, 2);
    assert.equal(h.service.needsPersist, true);
    assert.equal((await h.queueFile()).records.length, 2, 'the deletion did not reach disk yet');
    await h.service.dispose();
    assert.equal(h.service.needsPersist, false, 'the final dispose save succeeded and cleared the dirty flag');
    assert.deepEqual((await h.queueFile()).records, [], 'the spoken records were removed by the final save');
    const fresh = makeHarness(dir);
    assert.equal((await fresh.service.flush()).attempts, 0);
    assert.deepEqual(fresh.state.sent, []);
  });
});

/* -------------------------------------------------------------------------- */
/* Low-2: corrupt file, unreadable file, invalid entries, poison records      */
/* -------------------------------------------------------------------------- */

test('announce corrupt queue file: renamed to announce-queue.json.corrupt-<timestamp>, one load-corrupt audit, then an empty queue continues and later notifications are not lost', async () => {
  await withTempDir(async (dir) => {
    const queuePath = path.join(dir, ANNOUNCE_QUEUE_FILE);
    const corruptText = '{not valid json CORRUPT-BODY-MARK';
    await writeFile(queuePath, corruptText, 'utf8');
    const h = makeHarness(dir, { attached: false });
    const res = await h.tool.execute({ text: '损坏文件后的新通知' }, execFor('s1'));
    assert.equal(res.status, 'queued');
    const quarantined = (await readdir(dir)).filter((name) => name.startsWith(`${ANNOUNCE_QUEUE_FILE}.corrupt-`));
    assert.equal(quarantined.length, 1, 'the corrupt file is moved aside, not overwritten');
    assert.match(quarantined[0], /^announce-queue\.json\.corrupt-\d+$/);
    assert.equal(await readFile(path.join(dir, quarantined[0]), 'utf8'), corruptText);
    const valid = await h.queueFile();
    assert.deepEqual(valid.records.map((record) => record.text), [`${PREFIX_S1}损坏文件后的新通知`]);
    const corruptLogs = h.logs.filter((entry) => entry.meta && entry.meta.outcome === 'load-corrupt');
    assert.equal(corruptLogs.length, 1);
    assert.equal(JSON.stringify(corruptLogs).includes('CORRUPT-BODY-MARK'), false);
    assert.equal(JSON.stringify(h.logs).includes('损坏文件后的新通知'), false);
    // A second call does not quarantine again (the fresh queue file loads normally).
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    const res2 = await h.tool.execute({ text: '第二条新通知' }, execFor('s1'));
    assert.equal(res2.status, 'queued');
    assert.equal((await readdir(dir)).filter((name) => name.startsWith(`${ANNOUNCE_QUEUE_FILE}.corrupt-`)).length, 1);
    assert.equal((await h.queueFile()).records.length, 2);
  });
});

test('announce queue read failure: announce/flush return "通知队列读取失败，未发送", the unreadable file is not overwritten, nothing is spoken, and the next call retries the read successfully', async () => {
  await withTempDir(async (dir) => {
    const { ctl, store, real } = makeFlakyStore(dir);
    const seed = queuedRecord({
      id: 'ann_seed',
      eventId: 'evt_seed',
      createdAt: T0 - 1000,
      expiresAt: T0 + 60 * 60 * 1000,
      text: `${PREFIX_S1}原有排队`,
    });
    await real.save([seed]);
    const queuePath = path.join(dir, ANNOUNCE_QUEUE_FILE);
    const originalBytes = await readFile(queuePath, 'utf8');
    ctl.loadShouldFail = true;
    const h = makeHarness(dir, { store });
    await assert.rejects(() => h.tool.execute({ text: '读失败时的新通知' }, execFor('s1')), (error) => {
      assert.equal(error.message, '通知队列读取失败，未发送');
      assert.equal(error.message, ANNOUNCE_QUEUE_READ_FAILED_MESSAGE);
      assert.equal(error.code, 'queue-read-failed');
      return true;
    });
    await assert.rejects(() => h.service.flush(), (error) => {
      assert.equal(error.message, ANNOUNCE_QUEUE_READ_FAILED_MESSAGE);
      assert.equal(error.code, 'queue-read-failed');
      return true;
    });
    assert.equal(ctl.saves, 0, 'no write may happen on top of an unreadable queue');
    assert.equal(await readFile(queuePath, 'utf8'), originalBytes, 'the unreadable original file is untouched');
    assert.deepEqual(h.state.attempts, []);
    assert.equal(JSON.stringify(h.logs).includes('读失败时的新通知'), false);
    // The next call retries the read on the same service and replays the previously persisted record.
    ctl.loadShouldFail = false;
    h.state.attached = true;
    const flushed = await h.service.flush();
    assert.equal(flushed.delivered, 1);
    assert.deepEqual(h.state.sent, [`${PREFIX_S1}原有排队`]);
    // The failed calls consumed neither the rate-limit budget nor a dedupe key.
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    const ok = await h.tool.execute({ text: '读恢复后的通知' }, execFor('s1'));
    assert.equal(ok.status, 'sent');
    assert.equal(h.state.sent.at(-1), `${PREFIX_S1}读恢复后的通知`);
  });
});

test('announce store rename retry: two transient rename failures then success -> save resolves with the latest snapshot and leaves no temp file', async () => {
  await withTempDir(async (dir) => {
    let attempts = 0;
    const store = new AnnounceFileStore({
      dataDir: dir,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts === 2 || attempts === 3) {
          const error = new Error('injected transient rename failure');
          error.code = attempts === 2 ? 'EPERM' : 'EACCES';
          throw error;
        }
        await rename(from, to);
      },
    });
    const first = [queuedRecord({ id: 'ann_first', eventId: 'evt_first', text: `${PREFIX_S1}第一份` })];
    const latest = [
      queuedRecord({ id: 'ann_first', eventId: 'evt_first', text: `${PREFIX_S1}第一份` }),
      queuedRecord({ id: 'ann_latest', eventId: 'evt_latest', createdAt: T0 + 1, text: `${PREFIX_S1}最新快照` }),
    ];
    await store.save(first);
    assert.equal(attempts, 1);
    await store.save(latest);
    assert.equal(attempts, 4, 'the latest save retried twice and then succeeded');
    const parsed = JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
    assert.deepEqual(parsed.records.map((record) => record.id), ['ann_first', 'ann_latest']);
    assert.deepEqual(parsed.records.map((record) => record.text), [`${PREFIX_S1}第一份`, `${PREFIX_S1}最新快照`]);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left behind');
  });
});

test('announce store rename retry: persistent transient failure -> save rejects with the original error after 5 attempts and leaves no temp file; non-transient errors throw immediately', async () => {
  await withTempDir(async (dir) => {
    let attempts = 0;
    const original = new Error('persistent rename failure');
    original.code = 'EPERM';
    const store = new AnnounceFileStore({
      dataDir: dir,
      rename: async () => {
        attempts += 1;
        throw original;
      },
    });
    await assert.rejects(
      () => store.save([queuedRecord({ id: 'ann_never', eventId: 'evt_never' })]),
      (error) => {
        assert.equal(error, original, 'the original error is rethrown');
        assert.equal(error.code, 'EPERM');
        return true;
      },
    );
    assert.equal(attempts, 5, 'initial attempt + 4 retries');
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false, 'a failed rename never publishes the target');
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [], 'no temp file is left behind');
  });
  await withTempDir(async (dir) => {
    let attempts = 0;
    const fatal = new Error('non-transient rename failure');
    fatal.code = 'EIO';
    const store = new AnnounceFileStore({
      dataDir: dir,
      rename: async () => {
        attempts += 1;
        throw fatal;
      },
    });
    await assert.rejects(
      () => store.save([queuedRecord({ id: 'ann_fatal', eventId: 'evt_fatal' })]),
      (error) => error === fatal,
    );
    assert.equal(attempts, 1, 'non-transient errors are thrown without retry');
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
  });
});

test('announce load validation: wrong field types, non-queued status, empty/oversized text and expired entries are dropped with dropped-invalid audits; valid records are still delivered', async () => {
  await withTempDir(async (dir) => {
    const raw = [
      queuedRecord({ id: 'ann_ok', eventId: 'evt_ok', createdAt: T0 - 5000, expiresAt: T0 + 60 * 60 * 1000, text: `${PREFIX_S1}有效记录`, tries: 1 }),
      { ...queuedRecord({ id: 'ann_bad_type', eventId: 'evt_bad_type' }), tries: 'many' },
      queuedRecord({ id: 'ann_sent', eventId: 'evt_sent', status: 'sent' }),
      queuedRecord({ id: 'ann_empty', eventId: 'evt_empty', text: '   ' }),
      queuedRecord({ id: 'ann_long', eventId: 'evt_long', text: '😀'.repeat(ANNOUNCE_QUEUE_TEXT_MAX_CHARS + 1) }),
      queuedRecord({ id: 'ann_expired', eventId: 'evt_expired', createdAt: T0 - 30 * 60 * 60 * 1000, expiresAt: T0 - 1, text: `${PREFIX_S1}过期` }),
      null,
      { ...queuedRecord({ id: 'ann_not_text', eventId: 'evt_not_text' }), text: 42 },
      queuedRecord({ id: 'ann_ok2', eventId: 'evt_ok2', createdAt: T0 - 4000, expiresAt: T0 + 60 * 60 * 1000, text: `${PREFIX_S1}有效记录2` }),
    ];
    assert.equal(ANNOUNCE_QUEUE_TEXT_MAX_CHARS, 2000);
    assert.equal(normalizeLoadedRecord(raw[0], T0)?.id, 'ann_ok');
    assert.equal(normalizeLoadedRecord(raw[4], T0), undefined, '2001 code points is invalid');
    await writeFile(path.join(dir, ANNOUNCE_QUEUE_FILE), JSON.stringify({ version: 1, records: raw }, null, 2), 'utf8');
    const h = makeHarness(dir);
    h.state.attached = true;
    const flushed = await h.service.flush();
    assert.equal(flushed.delivered, 2);
    assert.deepEqual(h.state.sent.map((text) => text.slice(PREFIX_S1.length)), ['有效记录', '有效记录2']);
    const dropped = h.logs.filter((entry) => entry.meta && entry.meta.outcome === 'dropped-invalid');
    assert.equal(dropped.length, 7);
    assert.deepEqual(
      dropped.map((entry) => entry.meta.id).filter(Boolean).sort(),
      ['ann_bad_type', 'ann_empty', 'ann_expired', 'ann_long', 'ann_not_text', 'ann_sent'].sort(),
    );
    const allowedKeys = ['audit', 'outcome', 'id', 'sessionId', 'chars', 'status', 'tries'];
    for (const entry of dropped) {
      assert.equal(entry.meta.status, 'failed');
      for (const key of Object.keys(entry.meta)) assert.ok(allowedKeys.includes(key), `unexpected diagnostic key ${key}`);
    }
    assert.equal(JSON.stringify(h.logs).includes('有效记录'), false, 'diagnostics never contain the body');
    assert.deepEqual((await h.queueFile()).records, [], 'invalid entries were dropped from disk too');
  });
});

test('announce replay poison record: failures still stop the batch below tries 3; reaching 3 evicts the record (evicted-undeliverable) and the scan continues with the next records', async () => {
  await withTempDir(async (dir) => {
    const poison = queuedRecord({ id: 'ann_poison', eventId: 'evt_poison', createdAt: T0 + 1, expiresAt: T0 + 60 * 60 * 1000, text: `${PREFIX_S1}毒记录`, tries: 1 });
    const good1 = queuedRecord({ id: 'ann_good1', eventId: 'evt_good1', createdAt: T0 + 2, expiresAt: T0 + 60 * 60 * 1000, text: `${PREFIX_S1}正常一` });
    const good2 = queuedRecord({ id: 'ann_good2', eventId: 'evt_good2', createdAt: T0 + 3, expiresAt: T0 + 60 * 60 * 1000, text: `${PREFIX_S1}正常二` });
    await new AnnounceFileStore({ dataDir: dir }).save([poison, good1, good2]);
    const h = makeHarness(dir);
    assert.equal(ANNOUNCE_MAX_REPLAY_TRIES, 3);
    h.state.attached = true;
    h.state.failPredicate = (text) => text.includes('毒记录');
    // 1st failure: tries 1 → 2 (<3) → replay-failed and the batch stops; the good records stay untouched.
    const first = await h.service.flush();
    assert.deepEqual(first, { delivered: 0, expired: 0, remaining: 3, attempts: 1 });
    let disk = await h.queueFile();
    assert.deepEqual(disk.records.map((record) => [record.id, record.tries]), [['ann_poison', 2], ['ann_good1', 0], ['ann_good2', 0]]);
    assert.equal(
      h.logs.some((entry) => entry.meta && entry.meta.outcome === 'replay-failed' && entry.meta.id === 'ann_poison' && entry.meta.tries === 2),
      true,
    );
    // 2nd failure: tries 2 → 3 → evicted-undeliverable; the scan continues and both good records are delivered in order.
    const second = await h.service.flush();
    assert.deepEqual(second, { delivered: 2, expired: 0, remaining: 0, attempts: 3 });
    assert.deepEqual(h.state.sent.map((text) => text.slice(PREFIX_S1.length)), ['正常一', '正常二']);
    disk = await h.queueFile();
    assert.deepEqual(disk.records, []);
    const evicted = h.logs.filter((entry) => entry.meta && entry.meta.outcome === 'evicted-undeliverable');
    assert.equal(evicted.length, 1);
    assert.equal(evicted[0].meta.id, 'ann_poison');
    assert.equal(evicted[0].meta.tries, 3);
    assert.equal(evicted[0].meta.status, 'failed');
    assert.equal(h.state.attempts.filter((text) => text.includes('毒记录')).length, 2);
    assert.equal(h.state.attempts.length, 4);
  });
});

/* -------------------------------------------------------------------------- */
/* Lifecycle + diagnostics                                                    */
/* -------------------------------------------------------------------------- */

test('announce dispose: clears the in-memory queue, later calls reject, flush is a no-op, and the persisted file survives for the next load', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir, { attached: false });
    await h.tool.execute({ text: '卸载前排队' }, execFor('s1'));
    const before = await h.queueFile();
    assert.equal(before.records.length, 1);
    await h.service.dispose();
    assert.equal(h.service.isDisposed, true);
    h.state.attached = true;
    assert.deepEqual(await h.service.flush(), { delivered: 0, expired: 0, remaining: 0, attempts: 0 });
    assert.deepEqual(h.state.attempts, []);
    await assert.rejects(() => h.tool.execute({ text: '卸载后' }, execFor('s1')), (error) => {
      assert.equal(error.message, ANNOUNCE_DISPOSED_MESSAGE);
      assert.equal(error.code, 'disposed');
      return true;
    });
    assert.deepEqual(h.state.attempts, []);
    // the durable queue file is intentionally kept for the next plugin load
    assert.deepEqual((await h.queueFile()).records, before.records);
    const h2 = makeHarness(dir);
    const flushed = await h2.service.flush();
    assert.equal(flushed.delivered, 1);
    assert.deepEqual(h2.state.sent, [PREFIX_S1 + '卸载前排队']);
  });
});

test('announce cancellation: an aborted exec.signal sends nothing and persists nothing', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => h.tool.execute({ text: '取消的通知' }, execFor('s1', controller.signal)), (error) => {
      assert.equal(error.message, ANNOUNCE_CANCELLED_MESSAGE);
      assert.equal(error.code, 'cancelled');
      return true;
    });
    assert.deepEqual(h.state.attempts, []);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false);
  });
});

test('announce cancellation during the enqueue save: an abort observed after save resolves removes the just-persisted record (best effort), never delivers, and returns the cancellation message', async () => {
  await withTempDir(async (dir) => {
    const real = new AnnounceFileStore({ dataDir: dir });
    const controller = new AbortController();
    let releaseEnqueue;
    let blocked = false;
    const store = {
      dataDir: dir,
      load: () => real.load(),
      async save(records) {
        if (!blocked && records.some((record) => record.text.includes('取消测试'))) {
          blocked = true;
          await new Promise((resolve) => {
            releaseEnqueue = resolve;
          });
        }
        return real.save(records);
      },
    };
    // An older queued record must survive the cancellation cleanup.
    const existing = queuedRecord({
      id: 'ann_existing',
      eventId: 'evt_existing',
      createdAt: T0 - 1000,
      expiresAt: T0 + 60 * 60 * 1000,
      text: `${PREFIX_S1}早就排队的`,
    });
    await real.save([existing]);
    const h = makeHarness(dir, { store });
    h.state.attached = true;
    const pending = h.tool.execute({ text: '取消测试通知' }, execFor('s1', controller.signal));
    await waitUntil(() => typeof releaseEnqueue === 'function', { timeoutMs: 2000, intervalMs: 5 });
    controller.abort();
    releaseEnqueue();
    await assert.rejects(pending, (error) => {
      assert.equal(error.message, '操作已取消：请求已中止，未发送通知。');
      assert.equal(error.message, ANNOUNCE_CANCELLED_MESSAGE);
      assert.equal(error.code, 'cancelled');
      return true;
    });
    assert.deepEqual(h.state.attempts, [], 'the aborted call must not call sendCommentary');
    assert.deepEqual(h.state.sent, []);
    assert.deepEqual(h.state.attempts, []);
    const disk = await h.queueFile();
    assert.deepEqual(disk.records.map((record) => record.id), ['ann_existing'], 'the just-persisted cancelled record was removed; the older record stays');
    assert.equal(disk.records.some((record) => record.text.includes('取消测试')), false);
    assert.equal(h.service.needsPersist, false);
  });
});

test('announce persistence failure: returns "通知队列保存失败，未发送", speaks nothing, and does not consume the dedupe key', async () => {
  await withTempDir(async (dir) => {
    let fail = true;
    const real = new AnnounceFileStore({ dataDir: dir });
    const store = {
      dataDir: dir,
      async load() {
        return { entries: [], corrupt: false };
      },
      async save(records) {
        if (fail) throw new Error('disk full: RAW-DISK-ERROR');
        return real.save(records);
      },
    };
    const h = makeHarness(dir, { store });
    await assert.rejects(() => h.tool.execute({ text: '写不进去的通知', dedupeKey: 'reuse-me' }, execFor('s1')), (error) => {
      assert.equal(error.message, ANNOUNCE_PERSIST_FAILED_MESSAGE);
      assert.equal(error.code, 'persist-failed');
      return true;
    });
    assert.deepEqual(h.state.attempts, []);
    assert.equal(JSON.stringify(h.logs).includes('RAW-DISK-ERROR'), false);
    // rate limit was consumed by the attempt; after 5 s the same dedupeKey is accepted because persistence had failed.
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    fail = false;
    const ok = await h.tool.execute({ text: '重试成功', dedupeKey: 'reuse-me' }, execFor('s1'));
    assert.equal(ok.status, 'sent');
    assert.deepEqual(h.state.sent, [PREFIX_S1 + '重试成功']);
  });
});

test('announce diagnostics: only metadata (id/sessionId/chars/status/tries) is logged — never the body, title, dedupeKey, secret or raw errors', async () => {
  await withTempDir(async (dir) => {
    const h = makeHarness(dir);
    const MARK = '正文明文标记-Zebra-999';
    const TITLE_MARK = '日报会话';
    const KEY_MARK = 'dedupe-secret-key';
    // sent
    await h.tool.execute({ text: `${MARK} 第一次 SECRET-TOKEN`, dedupeKey: KEY_MARK }, execFor('s1'));
    // rate limited
    await assert.rejects(() => h.tool.execute({ text: `${MARK} 太快` }, execFor('s1')), { message: ANNOUNCE_RATE_LIMITED_MESSAGE });
    // duplicate
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    await assert.rejects(
      () => h.tool.execute({ text: `${MARK} 重复`, dedupeKey: KEY_MARK }, execFor('s1')),
      { message: ANNOUNCE_DUPLICATE_MESSAGE },
    );
    // queued (no call)
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    h.state.attached = false;
    const queued = await h.tool.execute({ text: `${MARK} 排队` }, execFor('s1'));
    assert.equal(queued.status, 'queued');
    // scrub failure
    h.tick(ANNOUNCE_PER_SESSION_INTERVAL_MS);
    h.state.scrub = (text) => (text.includes('FAIL') ? null : text);
    await assert.rejects(() => h.tool.execute({ text: `${MARK} FAIL` }, execFor('s1')), { message: ANNOUNCE_SCRUB_FAILED_MESSAGE });
    // invalid arguments
    await assert.rejects(() => h.tool.execute({ text: '' }, execFor('s1')), { message: ANNOUNCE_INVALID_TEXT_MESSAGE });
    // expired at replay
    h.tick(ANNOUNCE_TTL_MS + 1);
    h.state.attached = true;
    const flushed = await h.service.flush();
    assert.equal(flushed.expired, 1);

    const all = JSON.stringify(h.logs);
    for (const forbidden of [MARK, '正文明文', TITLE_MARK, KEY_MARK, 'SECRET-TOKEN', 'RAW-ERROR']) {
      assert.equal(all.includes(forbidden), false, `diagnostics leaked: ${forbidden}`);
    }
    const metas = h.logs.map((entry) => entry.meta).filter((meta) => meta && meta.audit === 'announce');
    assert.ok(metas.length >= 6);
    const allowedKeys = ['audit', 'outcome', 'id', 'sessionId', 'chars', 'status', 'tries'];
    for (const meta of metas) {
      for (const key of Object.keys(meta)) assert.ok(allowedKeys.includes(key), `unexpected diagnostic key ${key}`);
    }
    const outcomes = metas.map((meta) => meta.outcome);
    for (const outcome of ['sent', 'rate-limited', 'duplicate', 'queued', 'scrub-failed', 'invalid', 'expired']) {
      assert.ok(outcomes.includes(outcome), `missing outcome ${outcome}`);
    }
    const sentMeta = metas.find((meta) => meta.outcome === 'sent');
    assert.equal(sentMeta.sessionId, 's1');
    assert.equal(sentMeta.status, 'sent');
    assert.equal(sentMeta.tries, 0);
    assert.match(sentMeta.id, /^ann_/);
    assert.equal(typeof sentMeta.chars, 'number');
    assert.ok(sentMeta.chars > 0);
    const queuedMeta = metas.find((meta) => meta.outcome === 'queued');
    assert.equal(queuedMeta.status, 'queued');
    assert.equal(queuedMeta.tries, 1);
    assert.equal(queuedMeta.sessionId, 's1');
    const expiredMeta = metas.find((meta) => meta.outcome === 'expired');
    assert.equal(expiredMeta.status, 'failed');
    assert.equal(typeof expiredMeta.id, 'string');
    // logger message text is metadata only too
    for (const entry of h.logs) {
      assert.equal(typeof entry.message, 'string');
      assert.ok(entry.message.startsWith(ANNOUNCE_AUDIT_MESSAGE));
    }
    assert.equal(h.logs.map((entry) => entry.message).join('\n').includes(MARK), false);
  });
});

/* -------------------------------------------------------------------------- */
/* Real wiring: index.apply tool registration + manager ports                 */
/* -------------------------------------------------------------------------- */

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function createPluginCtx(dsh, logger) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const rpcHandlers = new Map();
  const effects = [];
  const ctx = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) {
        return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined;
      },
      async set(ref, value) {
        credentials.set(String(ref), value);
      },
      async unset(ref) {
        credentials.delete(String(ref));
      },
      async describe(ref) {
        return credentials.has(String(ref))
          ? { configured: true, source: 'file', writable: true, masked: '••••' }
          : { configured: false, writable: true };
      },
    },
    connection: {
      rpc: {
        handle(channel, handler) {
          rpcHandlers.set(channel, handler);
          return () => {
            rpcHandlers.delete(channel);
          };
        },
      },
    },
    logger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) {
      const disposer = fn();
      effects.push(disposer);
      return () => {};
    },
    fiber: {},
  };
  return {
    ctx,
    rpcHandlers,
    effects,
    async disposeEffects() {
      for (const disposer of effects.slice().reverse()) {
        if (typeof disposer === 'function') await disposer();
      }
    },
  };
}

function mockOptions() {
  return {
    allowed: ['s1'],
    snapshots: { s1: '通知会话' },
    sessions: [{ sessionId: 's1', title: '通知会话', cwd: 'D:\\work\\alpha', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-a', path: 'D:\\work\\alpha', title: 'Alpha', sessionIds: ['s1'] }],
  };
}

test('announce wiring: index.apply registers concertante_backend_announce on ctx.tools; real whitelist/title/scrub ports queue a scrubbed prefixed record; fiber unload unregisters and disposes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-announce-apply-'));
  let fake = null;
  try {
    const port = await getFreePort();
    const prep = new JsonStore({ dataDir: dir });
    await prep.saveSettings({
      ...DEFAULT_SETTINGS,
      allowedSessionIds: ['s1'],
      gateway: { port, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
    });
    await prep.dispose();
    const dsh = createMockDsh(mockOptions());
    const logs = { debug: [], info: [], warn: [], error: [] };
    const logger = {
      debug: (...args) => logs.debug.push(args),
      info: (...args) => logs.info.push(args),
      warn: (...args) => logs.warn.push(args),
      error: (...args) => logs.error.push(args),
    };
    fake = createPluginCtx(dsh, logger);
    const manager = indexMod.apply(fake.ctx, { dataDir: dir });
    await manager.ensureReady();
    const definition = dsh.tools.definitions.get('concertante_backend_announce');
    assert.ok(definition, 'concertante_backend_announce must be registered on the Host ctx.tools');
    assert.equal(definition, manager.mossAnnounceTool);
    assert.equal(dsh.tools.registerCalls.some((tool) => tool.name === 'concertante_backend_announce'), true);
    assert.deepEqual(definition.parameters.required, ['text']);
    assert.equal(definition.parameters.additionalProperties, false);

    // Caller identity is exec.agent.id (DSH Agent.id === SessionId). Non-whitelisted → fixed refusal, no queue.
    const outsiderText = '外部会话正文-WIRING-OUTSIDE';
    const denied = await dsh.tools.dispatch(definition, { id: 'not-whitelisted' }, 'concertante_backend_announce', { text: outsiderText });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.message, ANNOUNCE_NOT_WHITELISTED_MESSAGE);
    assert.equal(JSON.stringify(logs).includes('WIRING-OUTSIDE'), false);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false);

    // Whitelisted caller, no live call → queued. Real scrub replaces the MOSS key; real title comes from the snapshots.
    const secretText = `提醒：不要把 ${API_KEY} 发出去`;
    const res = await dsh.tools.dispatch(definition, { id: 's1' }, 'concertante_backend_announce', { text: secretText, urgent: true, dedupeKey: 'wiring-key' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.value, { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE });
    const file = JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
    assert.equal(file.version, 1);
    assert.equal(file.records.length, 1);
    const record = file.records[0];
    assert.equal(record.sessionId, 's1');
    assert.equal(record.sessionTitle, '通知会话');
    assert.equal(record.text, '来自会话「通知会话」：提醒：不要把 <redacted> 发出去');
    assert.equal(record.urgent, true);
    assert.equal(record.status, 'queued');
    assert.equal(record.tries, 1);
    assert.equal(JSON.stringify(file).includes(API_KEY), false);
    assert.equal(JSON.stringify(logs).includes(API_KEY), false);
    assert.equal(JSON.stringify(logs).includes('正文明文') || JSON.stringify(logs).includes('提醒：不要把'), false);
    const rendered = definition.output.render({}, res.value);
    assert.deepEqual(JSON.parse(rendered[0].text), { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE });

    // Plugin fiber unload: tool unregistered + manager/queue service disposed.
    await fake.disposeEffects();
    fake = null;
    assert.equal(dsh.tools.definitions.has('concertante_backend_announce'), false);
    assert.equal(manager.announceService.isDisposed, true);
    await assert.rejects(
      () => definition.execute({ text: '卸载后' }, { agent: { id: 's1' }, signal: new AbortController().signal }),
      { message: ANNOUNCE_DISPOSED_MESSAGE },
    );
    // the durable queue file remains for the next plugin load
    assert.equal(JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8')).records.length, 1);
  } finally {
    if (fake) {
      try {
        await fake.disposeEffects();
      } catch {
        /* ignore */
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('announce readiness wiring: a call before credentials resolve waits for the 5 s gate → "MOSS 尚未就绪，请稍后再试", nothing persisted/spoken/logged; after ready the same text is scrubbed and queued', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-announce-ready-'));
  let fake = null;
  let releaseCredentials = null;
  try {
    const port = await getFreePort();
    const prep = new JsonStore({ dataDir: dir });
    await prep.saveSettings({
      ...DEFAULT_SETTINGS,
      allowedSessionIds: ['s1'],
      gateway: { port, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
    });
    await prep.dispose();
    const dsh = createMockDsh(mockOptions());
    const logs = { debug: [], info: [], warn: [], error: [] };
    const logger = {
      debug: (...args) => logs.debug.push(args),
      info: (...args) => logs.info.push(args),
      warn: (...args) => logs.warn.push(args),
      error: (...args) => logs.error.push(args),
    };
    fake = createPluginCtx(dsh, logger);
    // Delay credential resolution: manager.init() loads settings first, then
    // stays in refreshActiveSecrets() until we release this gate.
    const blocked = new Promise((resolve) => {
      releaseCredentials = resolve;
    });
    const originalResolve = fake.ctx.credentials.resolve.bind(fake.ctx.credentials);
    fake.ctx.credentials.resolve = async (ref) => {
      await blocked;
      return originalResolve(ref);
    };
    const manager = indexMod.apply(fake.ctx, { dataDir: dir });
    // Do NOT await manager.ensureReady(): this is the exact window of Medium-1.
    const definition = dsh.tools.definitions.get('concertante_backend_announce');
    assert.ok(definition, 'concertante_backend_announce is registered synchronously by index.apply');
    const sentinel = '就绪前正文-READY-SECRET-777';
    const started = Date.now();
    const early = await dsh.tools.dispatch(definition, { id: 's1' }, 'concertante_backend_announce', {
      text: `提醒 ${sentinel}`,
      dedupeKey: 'ready-key',
    });
    const elapsed = Date.now() - started;
    assert.equal(early.ok, false, 'the call must not pass before the active secret set is loaded');
    assert.equal(early.error.message, ANNOUNCE_NOT_READY_MESSAGE);
    assert.equal(early.error.message, 'MOSS 尚未就绪，请稍后再试');
    assert.ok(elapsed >= 4000 && elapsed < 15000, `expected the 5 s readiness timeout, waited ${elapsed}ms`);
    assert.equal(await fileExists(path.join(dir, ANNOUNCE_QUEUE_FILE)), false, 'not-ready must not persist anything');
    assert.equal(JSON.stringify(logs).includes(sentinel), false, 'no audit/log may contain the body');
    assert.equal(JSON.stringify(logs).includes(API_KEY), false);

    // Release credentials → init completes → the same call (same dedupeKey, same
    // clock window: the rejected call consumed no budget) is now scrubbed & queued.
    releaseCredentials();
    await manager.ensureReady();
    const late = await dsh.tools.dispatch(definition, { id: 's1' }, 'concertante_backend_announce', {
      text: `提醒 ${sentinel} ${API_KEY}`,
      dedupeKey: 'ready-key',
    });
    assert.equal(late.ok, true, JSON.stringify(late));
    assert.deepEqual(late.value, { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE });
    const file = JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
    assert.equal(file.records.length, 1);
    assert.equal(file.records[0].text, `来自会话「通知会话」：提醒 ${sentinel} <redacted>`);
    assert.equal(file.records[0].text.includes(API_KEY), false, 'the MOSS key must be replaced by <redacted>');
    assert.equal(JSON.stringify(file).includes(API_KEY), false);
    assert.equal(JSON.stringify(logs).includes(sentinel), false, 'audit never logs the notification body');
    assert.equal(JSON.stringify(logs).includes(API_KEY), false);
    await fake.disposeEffects();
    fake = null;
  } finally {
    if (releaseCredentials) {
      try {
        releaseCredentials();
      } catch {
        /* ignore */
      }
    }
    if (fake) {
      try {
        await fake.disposeEffects();
      } catch {
        /* ignore */
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('announce wiring: queued notifications replay after call configure in createdAt order, max 5 per call, expired dropped; a reconnect replays the rest', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-announce-call-'));
  let manager = null;
  let mock = null;
  try {
    mock = await startMockMoss({ port: 0, apiKey: API_KEY });
    const port = await getFreePort();
    const prep = new JsonStore({ dataDir: dir });
    await prep.saveSettings({
      ...DEFAULT_SETTINGS,
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
      timelineReceipts: false,
      gateway: { port, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
    });
    await prep.dispose();
    const now = Date.now();
    const expired = queuedRecord({
      id: 'ann_expired',
      eventId: 'evt_expired',
      createdAt: now - 120_000,
      expiresAt: now - 1000,
      text: '来自会话「通知会话」：过期的补播 ANN-MARK-EXPIRED',
    });
    const valid = [];
    for (let i = 1; i <= 7; i += 1) {
      valid.push(queuedRecord({
        id: `ann_seed_${i}`,
        eventId: `evt_seed_${i}`,
        createdAt: now - 60_000 + i,
        expiresAt: now + 60 * 60 * 1000,
        text: `来自会话「通知会话」：补播 ANN-MARK-${i}`,
      }));
    }
    // Persist out of createdAt order (reversed valid records, expired in the middle).
    // Seeded BEFORE the manager exists so its warm-up load sees these records.
    await new AnnounceFileStore({ dataDir: dir }).save([valid[6], valid[5], valid[4], valid[3], expired, valid[2], valid[1], valid[0]]);

    const dsh = createMockDsh(mockOptions());
    const fake = createPluginCtx(dsh, { debug() {}, info() {}, warn() {}, error() {} });
    const store = new JsonStore({ dataDir: dir });
    manager = new GlobalVoiceManager({
      ctx: fake.ctx,
      store,
      mossUrl: mock.url,
      mossModel: 'moss-live-1.0',
      mossTiming: FAST_TIMING,
      createToolRegistry: () => dsh.tools,
      executorOptions: FAST_EXECUTOR,
      timeline: { minIntervalMs: 5000, burst: 2, selfCheckMs: 60000 },
      now: Date.now,
    });
    await manager.ensureReady();
    const announcements = () => mock.received('session.commentary.append')
      .map((entry) => entry.frame && entry.frame.content)
      .filter((content) => typeof content === 'string' && content.includes('ANN-MARK-'));
    const expected = (i) => `来自会话「通知会话」：补播 ANN-MARK-${i}`;
    // The replay sends synchronously in the scan loop and persists the shrunk queue
    // right after; the mock server can observe the frames before that async save
    // finishes, so queue-file assertions wait for the persisted state too.
    const queueRecords = async () => {
      try {
        const parsed = JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
        return Array.isArray(parsed.records) ? parsed.records : [];
      } catch {
        return [];
      }
    };

    const snapshot = await manager.startCall();
    assert.equal(snapshot.state, 'attached');
    await waitUntil(() => announcements().length >= 5, { timeoutMs: 4000, intervalMs: 10 });
    await delay(150);
    assert.deepEqual(announcements(), [1, 2, 3, 4, 5].map(expected), 'first call: first 5 in createdAt order');
    assert.equal(announcements().some((content) => content.includes('EXPIRED')), false, 'expired notification is never spoken');
    await waitUntil(async () => (await queueRecords()).length === 2, { timeoutMs: 3000, intervalMs: 10 });
    const remainingRecords = await queueRecords();
    assert.deepEqual(remainingRecords.map((record) => record.id), ['ann_seed_6', 'ann_seed_7']);
    assert.equal(remainingRecords.every((record) => record.status === 'queued' && record.tries === 0), true);
    // The remaining 2 wait for the next scan: they are not sent while this call stays attached.
    await delay(150);
    assert.equal(announcements().length, 5);

    // Transport reconnect → configure succeeds again → the next scan replays the remaining 2.
    mock.dropActive();
    await waitUntil(() => mock.state.upgrades.length >= 2, { timeoutMs: 5000, intervalMs: 10 });
    await waitUntil(() => announcements().length >= 7, { timeoutMs: 6000, intervalMs: 10 });
    await waitUntil(() => manager.getCallState() === 'attached', { timeoutMs: 5000, intervalMs: 10 });
    assert.deepEqual(announcements().slice(5), [6, 7].map(expected), 'reconnect replays the rest in order');
    await waitUntil(async () => (await queueRecords()).length === 0, { timeoutMs: 10000, intervalMs: 25 });
    const file = JSON.parse(await readFile(path.join(dir, ANNOUNCE_QUEUE_FILE), 'utf8'));
    assert.deepEqual(file.records, []);
    assert.equal(manager.getCallSnapshot().lastError, null);
  } finally {
    if (manager) {
      try {
        await manager.dispose();
      } catch {
        /* ignore */
      }
    }
    if (mock) {
      try {
        await mock.close();
      } catch {
        /* ignore */
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
