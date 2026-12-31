// Unit tests for src/store.ts — imported directly from the TypeScript source
// (Node type stripping via the shared resolve hook), so no build is needed.
// Every test uses its own temporary data directory under os.tmpdir() and
// removes it afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { registerTsSourceImports } from './helpers/mock-dsh.mjs';

registerTsSourceImports();
const {
  JsonStore,
  createDefaultStore,
  defaultDataDir,
  validateSettings,
  normalizeSessionCreatePermission,
  SESSION_CREATE_PERMISSION_MODES,
  normalizeSessionCreatePreset,
  SESSION_CREATE_PRESETS,
  normalizeLlmReviewSettings,
  LLM_REVIEW_MODELS,
  LLM_REVIEW_MODES,
  MAX_TASKS,
  MAX_OUTBOX_FRAMES,
  OUTBOX_TTL_MS,
  MAX_CALLS,
  MAX_SUMMARIES,
  DEFAULT_STORE_LIMITS,
  PROFILE_LIMITS,
} = await import('../src/store.ts');
const { DEFAULT_SETTINGS } = await import('../src/types.ts');
const { sha256Hex } = await import('../src/util.ts');

const T = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeTmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-concertante-store-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeStore(t, dataDir, options = {}) {
  const store = new JsonStore({ dataDir, ...options });
  t.after(async () => {
    await store.dispose();
  });
  return store;
}

function makeTask(taskId, overrides = {}) {
  return {
    taskId,
    delegationId: `del-${taskId}`,
    targetSessionId: 'session-1',
    targetTitle: `任务 ${taskId}`,
    objective: '测试目标',
    status: 'queued',
    createdAt: T,
    updatedAt: T,
    progress: [],
    ...overrides,
  };
}

function makeFrame(id, overrides = {}) {
  return {
    id,
    eventId: `evt-${id}`,
    delegationId: 'del-1',
    kind: 'commentary',
    content: `内容 ${id}`,
    status: 'completed',
    createdAt: T,
    tries: 0,
    ...overrides,
  };
}

function settingsNamed(name) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.profile.personaName = name;
  return settings;
}

async function readRaw(dir, fileName) {
  return JSON.parse(await fs.readFile(path.join(dir, fileName), 'utf8'));
}

async function readText(dir, fileName) {
  return fs.readFile(path.join(dir, fileName), 'utf8');
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function dirNames(dir) {
  return (await fs.readdir(dir)).sort();
}

// ---------------------------------------------------------------------------
// Defaults, constants, factory
// ---------------------------------------------------------------------------

test('default data dir is ~/.dsh/moss-concertante and the factory targets it', () => {
  const expected = path.join(os.homedir(), '.dsh', 'moss-concertante');
  assert.equal(defaultDataDir(), expected);
  assert.equal(path.basename(expected), 'moss-concertante');
  assert.equal(path.basename(path.dirname(expected)), '.dsh');

  const store = createDefaultStore();
  assert.ok(store instanceof JsonStore);
  assert.equal(store.dataDir, path.resolve(expected));
  // Must not point at the legacy third-party directory.
  assert.equal(store.dataDir.includes(`${path.sep}moss-live${path.sep}`), false);
  assert.equal(store.dataDir.endsWith(`${path.sep}moss-concertante`), true);

  assert.equal(MAX_TASKS, 500);
  assert.equal(MAX_OUTBOX_FRAMES, 2000);
  assert.equal(OUTBOX_TTL_MS, 30 * DAY_MS);
  assert.equal(MAX_CALLS, 200);
  assert.equal(MAX_SUMMARIES, 200);
  assert.deepEqual(DEFAULT_STORE_LIMITS, {
    maxTasks: 500,
    maxOutboxFrames: 2000,
    outboxTtlMs: 30 * DAY_MS,
    maxCalls: 200,
    maxSummaries: 200,
  });
});

test('constructor resolves dataDir and falls back on invalid limit overrides', async (t) => {
  const dir = await makeTmp(t);
  const nested = path.join(dir, 'a', 'b');
  const store = new JsonStore({ dataDir: nested, limits: { maxTasks: 0, maxOutboxFrames: -1, outboxTtlMs: -5, maxCalls: NaN, maxSummaries: 2.9 } });
  assert.equal(store.dataDir, path.resolve(nested));
  assert.equal(store.limits.maxTasks, 500);
  assert.equal(store.limits.maxOutboxFrames, 2000);
  assert.equal(store.limits.outboxTtlMs, OUTBOX_TTL_MS);
  assert.equal(store.limits.maxCalls, 200);
  assert.equal(store.limits.maxSummaries, 2);
  // Nothing has been written just by constructing the store.
  assert.equal(await fileExists(nested), false);

  const viaEmptyOptions = new JsonStore();
  assert.equal(viaEmptyOptions.dataDir, path.resolve(defaultDataDir()));
  await store.dispose();
  await viaEmptyOptions.dispose();
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test('settings: missing file yields a fresh defaults clone; save/load roundtrip persists', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir);

  const first = await store.loadSettings();
  assert.deepEqual(first, DEFAULT_SETTINGS);
  // Returned defaults must be independent copies, never shared module state.
  first.profile.personaName = '被改坏的名字';
  first.allowedSessionIds.push('mutated');
  first.gateway.port = 1;
  const second = await store.load();
  assert.deepEqual(second, DEFAULT_SETTINGS);
  assert.equal(DEFAULT_SETTINGS.profile.personaName, '小莫');
  assert.deepEqual(DEFAULT_SETTINGS.allowedSessionIds, []);
  assert.equal(DEFAULT_SETTINGS.gateway.port, 17862);

  const custom = structuredClone(DEFAULT_SETTINGS);
  custom.allowedSessionIds = ['session-a', 'session-b'];
  custom.profile.personaName = '小莫二号';
  custom.profile.aliases = ['莫莫', '小莫'];
  custom.profile.personaPrompt = '你是小莫。';
  custom.profile.replyRules = '回答简短。';
  custom.profile.scenarioPreset = 'eager';
  custom.profile.scenarioDescription = '日常助手';
  custom.profile.replyLanguage = 'zh-CN';
  custom.profile.voiceId = 'voice-1';
  custom.profile.speechRate = 1.25;
  custom.profile.volumeDb = -3;
  custom.profile.idleTimeoutS = 45;
  custom.profile.wakePolicy = 'none';
  custom.profile.outputSampleRate = 16000;
  custom.profile.deliveryLeadMs = 800;
  custom.profile.stableUserId = 'user-abc';
  custom.gateway = { port: 18000, tailscaleEnabled: true, tailscaleAddress: '100.64.0.1', sourceAllowlist: ['100.64.0.1'] };
  custom.summarizer = { provider: 'local-provider', model: 'local-model' };
  custom.timelineReceipts = false;
  custom.credentials = { moss_key: { allowBackendModelRead: false }, site_password: { allowBackendModelRead: true } };

  const saved = await store.save(custom);
  assert.deepEqual(saved, custom);
  assert.deepEqual(await readRaw(dir, 'settings.json'), custom);
  assert.deepEqual(await dirNames(dir), ['settings.json']);
  assert.deepEqual(await store.loadSettings(), custom);

  // Persisted across store instances.
  const reloaded = await new JsonStore({ dataDir: dir }).loadSettings();
  assert.deepEqual(reloaded, custom);

  // Mutating the caller's object after save must not affect the store.
  custom.profile.personaName = '外部修改';
  assert.equal((await store.loadSettings()).profile.personaName, '小莫二号');
});

test('settings: boundary values inside every allowed range are accepted', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir);

  const low = structuredClone(DEFAULT_SETTINGS);
  low.gateway.port = 1;
  low.profile.speechRate = PROFILE_LIMITS.speechRate.min;
  low.profile.volumeDb = PROFILE_LIMITS.volumeDb.min;
  low.profile.idleTimeoutS = PROFILE_LIMITS.idleTimeoutS.min;
  low.profile.deliveryLeadMs = PROFILE_LIMITS.deliveryLeadMs.min;
  low.profile.scenarioPreset = 'cautious';
  low.profile.outputSampleRate = 48000;
  low.profile.wakePolicy = 'speech';
  low.profile.voiceId = '';
  low.profile.stableUserId = '';
  low.summarizer = null;
  await store.saveSettings(low);
  assert.deepEqual(await store.loadSettings(), low);

  const high = structuredClone(DEFAULT_SETTINGS);
  high.gateway.port = 65535;
  high.profile.speechRate = PROFILE_LIMITS.speechRate.max;
  high.profile.volumeDb = PROFILE_LIMITS.volumeDb.max;
  high.profile.idleTimeoutS = PROFILE_LIMITS.idleTimeoutS.max;
  high.profile.deliveryLeadMs = PROFILE_LIMITS.deliveryLeadMs.max;
  high.profile.scenarioPreset = 'eager';
  high.profile.outputSampleRate = 24000;
  high.profile.wakePolicy = 'none';
  high.summarizer = { provider: 'p', model: 'm' };
  high.timelineReceipts = true;
  high.credentials = {};
  await store.saveSettings(high);
  assert.deepEqual(await store.loadSettings(), high);
});

test('settings: invalid values are rejected without touching the file', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir);
  const valid = structuredClone(DEFAULT_SETTINGS);
  await store.saveSettings(valid);
  const baselineText = await readText(dir, 'settings.json');

  assert.doesNotThrow(() => validateSettings(valid));
  assert.throws(() => validateSettings(null), /Invalid settings/);
  assert.throws(() => validateSettings({}), /Invalid settings/);

  const mutate = (fn) => {
    const copy = structuredClone(valid);
    fn(copy);
    return copy;
  };
  const cases = [
    ['root null', null],
    ['root array', []],
    ['allowedSessionIds string', mutate((s) => { s.allowedSessionIds = 'session-1'; })],
    ['allowedSessionIds null', mutate((s) => { s.allowedSessionIds = null; })],
    ['allowedSessionIds non-string entry', mutate((s) => { s.allowedSessionIds = ['ok', 2]; })],
    ['allowedSessionIds empty entry', mutate((s) => { s.allowedSessionIds = ['']; })],
    ['profile missing', mutate((s) => { s.profile = undefined; })],
    ['profile not object', mutate((s) => { s.profile = 'x'; })],
    ['speechRate too low', mutate((s) => { s.profile.speechRate = PROFILE_LIMITS.speechRate.min - 0.01; })],
    ['speechRate too high', mutate((s) => { s.profile.speechRate = PROFILE_LIMITS.speechRate.max + 0.01; })],
    ['speechRate NaN', mutate((s) => { s.profile.speechRate = NaN; })],
    ['speechRate string', mutate((s) => { s.profile.speechRate = '1'; })],
    ['speechRate undefined', mutate((s) => { delete s.profile.speechRate; })],
    ['volumeDb too low', mutate((s) => { s.profile.volumeDb = PROFILE_LIMITS.volumeDb.min - 0.01; })],
    ['volumeDb too high', mutate((s) => { s.profile.volumeDb = PROFILE_LIMITS.volumeDb.max + 0.01; })],
    ['volumeDb NaN', mutate((s) => { s.profile.volumeDb = NaN; })],
    ['volumeDb string', mutate((s) => { s.profile.volumeDb = '-3'; })],
    ['volumeDb undefined', mutate((s) => { delete s.profile.volumeDb; })],
    ['idleTimeoutS too low', mutate((s) => { s.profile.idleTimeoutS = 4.9; })],
    ['idleTimeoutS too high', mutate((s) => { s.profile.idleTimeoutS = 601; })],
    ['deliveryLeadMs below protocol minimum (50 = the old M0 mistake)', mutate((s) => { s.profile.deliveryLeadMs = 50; })],
    ['deliveryLeadMs too low', mutate((s) => { s.profile.deliveryLeadMs = PROFILE_LIMITS.deliveryLeadMs.min - 0.01; })],
    ['deliveryLeadMs too high', mutate((s) => { s.profile.deliveryLeadMs = PROFILE_LIMITS.deliveryLeadMs.max + 0.01; })],
    ['deliveryLeadMs NaN', mutate((s) => { s.profile.deliveryLeadMs = NaN; })],
    ['deliveryLeadMs undefined', mutate((s) => { delete s.profile.deliveryLeadMs; })],
    ['outputSampleRate invalid', mutate((s) => { s.profile.outputSampleRate = 44100; })],
    ['wakePolicy invalid', mutate((s) => { s.profile.wakePolicy = 'always'; })],
    ['scenarioPreset invalid', mutate((s) => { s.profile.scenarioPreset = 'wild'; })],
    ['memoryScope invalid', mutate((s) => { s.profile.memoryScope = 'global'; })],
    ['personaName empty', mutate((s) => { s.profile.personaName = ''; })],
    ['personaName too long', mutate((s) => { s.profile.personaName = '名'.repeat(65); })],
    ['aliases not array', mutate((s) => { s.profile.aliases = '别名'; })],
    ['aliases too many', mutate((s) => { s.profile.aliases = Array.from({ length: 33 }, (_, i) => `a${i}`); })],
    ['alias too long', mutate((s) => { s.profile.aliases = ['x'.repeat(65)]; })],
    ['personaPrompt not string', mutate((s) => { s.profile.personaPrompt = 42; })],
    ['personaPrompt too long', mutate((s) => { s.profile.personaPrompt = 'x'.repeat(8001); })],
    ['replyRules too long', mutate((s) => { s.profile.replyRules = 'x'.repeat(8001); })],
    ['scenarioDescription too long', mutate((s) => { s.profile.scenarioDescription = 'x'.repeat(4001); })],
    ['replyLanguage empty', mutate((s) => { s.profile.replyLanguage = ''; })],
    ['voiceId not string', mutate((s) => { s.profile.voiceId = 7; })],
    ['stableUserId too long', mutate((s) => { s.profile.stableUserId = 'u'.repeat(129); })],
    ['gateway missing', mutate((s) => { s.gateway = undefined; })],
    ['port 0', mutate((s) => { s.gateway.port = 0; })],
    ['port 65536', mutate((s) => { s.gateway.port = 65536; })],
    ['port fractional', mutate((s) => { s.gateway.port = 17862.5; })],
    ['port string', mutate((s) => { s.gateway.port = '17862'; })],
    ['port NaN', mutate((s) => { s.gateway.port = NaN; })],
    ['tailscaleEnabled non-boolean', mutate((s) => { s.gateway.tailscaleEnabled = 'yes'; })],
    ['tailscaleAddress non-string', mutate((s) => { s.gateway.tailscaleAddress = 5; })],
    ['sourceAllowlist non-array', mutate((s) => { s.gateway.sourceAllowlist = '100.64.0.1'; })],
    ['sourceAllowlist non-string entry', mutate((s) => { s.gateway.sourceAllowlist = [5]; })],
    ['summarizer string', mutate((s) => { s.summarizer = 'model'; })],
    ['summarizer empty provider', mutate((s) => { s.summarizer = { provider: '', model: 'm' }; })],
    ['summarizer empty model', mutate((s) => { s.summarizer = { provider: 'p', model: ' ' }; })],
    ['summarizer missing model', mutate((s) => { s.summarizer = { provider: 'p' }; })],
    ['timelineReceipts non-boolean', mutate((s) => { s.timelineReceipts = 'true'; })],
    ['credentials array', mutate((s) => { s.credentials = []; })],
    ['credentials entry null', mutate((s) => { s.credentials = { moss: null }; })],
    ['credentials flag non-boolean', mutate((s) => { s.credentials = { moss: { allowBackendModelRead: 'yes' } }; })],
  ];

  for (const [name, bad] of cases) {
    await assert.rejects(
      store.saveSettings(bad),
      (error) => error instanceof Error && /Invalid settings/.test(error.message),
      `expected rejection for: ${name}`,
    );
    assert.throws(() => validateSettings(bad), /Invalid settings/, `validateSettings should reject: ${name}`);
  }

  // None of the rejected saves touched the file.
  assert.equal(await readText(dir, 'settings.json'), baselineText);
  assert.deepEqual(await dirNames(dir), ['settings.json']);
  assert.deepEqual(await store.loadSettings(), valid);

  // The queue is not poisoned by validation failures.
  const fixed = structuredClone(valid);
  fixed.profile.personaName = '恢复正常';
  await store.saveSettings(fixed);
  assert.equal((await store.loadSettings()).profile.personaName, '恢复正常');
});

test('settings: partial stored files merge over defaults; invalid stored files are quarantined', async (t) => {
  const dir = await makeTmp(t);
  const fixedNow = T;
  const store = makeStore(t, dir, { now: () => fixedNow });

  // Partial but valid JSON: missing fields fall back to defaults.
  await fs.writeFile(
    path.join(dir, 'settings.json'),
    JSON.stringify({ allowedSessionIds: ['s1'], profile: { personaName: '部分配置' } }),
  );
  const merged = await store.loadSettings();
  assert.deepEqual(merged.allowedSessionIds, ['s1']);
  assert.equal(merged.profile.personaName, '部分配置');
  assert.equal(merged.profile.replyLanguage, 'zh');
  assert.equal(merged.profile.outputSampleRate, 24000);
  assert.equal(merged.gateway.port, 17862);
  assert.deepEqual(merged.credentials, {});
  assert.deepEqual(merged.credentials, DEFAULT_SETTINGS.credentials);
  assert.equal(merged.timelineReceipts, true);
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'valid partial file is not quarantined');
  // Defaults merged into a partial file must be deep, unshared copies: mutating
  // nested arrays/objects cannot poison DEFAULT_SETTINGS or later loads.
  merged.profile.aliases.push('污染别名');
  merged.gateway.sourceAllowlist.push('10.0.0.9');
  merged.allowedSessionIds.push('polluted-session');
  merged.credentials.injected = { allowBackendModelRead: true };
  assert.deepEqual(DEFAULT_SETTINGS.profile.aliases, []);
  assert.deepEqual(DEFAULT_SETTINGS.gateway.sourceAllowlist, []);
  assert.deepEqual(DEFAULT_SETTINGS.allowedSessionIds, []);
  assert.deepEqual(DEFAULT_SETTINGS.credentials, {});
  const reloadedPartial = await store.loadSettings();
  assert.deepEqual(reloadedPartial.profile.aliases, []);
  assert.deepEqual(reloadedPartial.gateway.sourceAllowlist, []);
  assert.deepEqual(reloadedPartial.allowedSessionIds, ['s1']);
  assert.deepEqual(reloadedPartial.credentials, {});

  // Valid JSON with out-of-range values is treated like corrupt content.
  const invalidText = JSON.stringify({ ...structuredClone(DEFAULT_SETTINGS), gateway: { ...DEFAULT_SETTINGS.gateway, port: 99999 } });
  await fs.writeFile(path.join(dir, 'settings.json'), invalidText);
  const fallback = await store.loadSettings();
  assert.deepEqual(fallback, DEFAULT_SETTINGS);
  assert.equal(await fileExists(path.join(dir, 'settings.json')), false);
  assert.equal(await readText(dir, `settings.json.corrupt-${fixedNow}`), invalidText);
});

// ---------------------------------------------------------------------------
// P15: media.output.configure profile fields (speechRate / volumeDb / deliveryLeadMs)
// ---------------------------------------------------------------------------

test('P15 profile defaults & limits: three nullable output fields, no legacy volume, probe-measured ranges exposed via PROFILE_LIMITS', () => {
  assert.equal(DEFAULT_SETTINGS.profile.speechRate, null);
  assert.equal(DEFAULT_SETTINGS.profile.volumeDb, null);
  assert.equal(DEFAULT_SETTINGS.profile.deliveryLeadMs, null);
  assert.equal('volume' in DEFAULT_SETTINGS.profile, false, 'legacy 0..1 volume field is removed from VoiceProfile');
  assert.deepEqual({ ...PROFILE_LIMITS.speechRate }, { min: 0.5, max: 1.5, default: 1 });
  assert.deepEqual({ ...PROFILE_LIMITS.volumeDb }, { min: -20, max: 16, default: 0 });
  assert.deepEqual({ ...PROFILE_LIMITS.deliveryLeadMs }, { min: 300, max: 10000, default: 2000 });
  assert.equal('volume' in PROFILE_LIMITS, false);
});

test('P15 profile validation: null accepted for all three, probe boundary + fractional values accepted, explicit null overrides in saved settings', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir);

  // All null (follow server default) is the default and round-trips.
  const allNull = structuredClone(DEFAULT_SETTINGS);
  assert.doesNotThrow(() => validateSettings(allNull));
  await store.saveSettings(allNull);
  assert.deepEqual(await store.loadSettings(), allNull);

  // Mixed explicit values / null.
  const mixed = structuredClone(DEFAULT_SETTINGS);
  mixed.profile.speechRate = 1.25;
  mixed.profile.volumeDb = -3;
  mixed.profile.deliveryLeadMs = 800;
  await store.saveSettings(mixed);
  assert.deepEqual(await store.loadSettings(), mixed);

  const partialNull = structuredClone(mixed);
  partialNull.profile.speechRate = null;
  partialNull.profile.deliveryLeadMs = null;
  await store.saveSettings(partialNull);
  const reloaded = await store.loadSettings();
  assert.equal(reloaded.profile.speechRate, null);
  assert.equal(reloaded.profile.volumeDb, -3);
  assert.equal(reloaded.profile.deliveryLeadMs, null);

  // Probe P15 accepted points: closed endpoints and fractional values.
  const boundary = structuredClone(DEFAULT_SETTINGS);
  boundary.profile.speechRate = 0.5;
  boundary.profile.volumeDb = -20;
  boundary.profile.deliveryLeadMs = 300;
  assert.doesNotThrow(() => validateSettings(boundary));
  boundary.profile.speechRate = 1.5;
  boundary.profile.volumeDb = 16;
  boundary.profile.deliveryLeadMs = 10000;
  assert.doesNotThrow(() => validateSettings(boundary));
  boundary.profile.speechRate = 1.05;
  boundary.profile.volumeDb = -3.5;
  boundary.profile.deliveryLeadMs = 300.5;
  assert.doesNotThrow(() => validateSettings(boundary));
});

test('P15 legacy settings migration: stored volume 0..1 is dropped (treated as null, never converted); other fields kept; old unrepresentable defaults become null; truly corrupt values still quarantine', async (t) => {
  const dir = await makeTmp(t);
  const fixedNow = T;
  const store = makeStore(t, dir, { now: () => fixedNow });

  // Old file written by the previous Host version (old defaults persisted).
  const legacy = {
    allowedSessionIds: ['s1'],
    profile: {
      personaName: '旧配置',
      aliases: ['旧别名'],
      personaPrompt: '旧提示',
      replyRules: '旧规则',
      voiceId: 'voice-1',
      speechRate: 1.25,
      volume: 0.8,
      idleTimeoutS: 45,
      deliveryLeadMs: 250,
      stableUserId: 'user-abc',
    },
    gateway: { port: 18000 },
  };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(legacy));
  const migrated = await store.loadSettings();
  assert.equal(migrated.profile.personaName, '旧配置');
  assert.deepEqual(migrated.profile.aliases, ['旧别名']);
  assert.equal(migrated.profile.personaPrompt, '旧提示');
  assert.equal(migrated.profile.replyRules, '旧规则');
  assert.equal(migrated.profile.voiceId, 'voice-1');
  assert.equal(migrated.profile.idleTimeoutS, 45);
  assert.equal(migrated.profile.stableUserId, 'user-abc');
  assert.equal(migrated.allowedSessionIds[0], 's1');
  // volume: 0.8 must NOT become a dB value; the field disappears entirely.
  assert.equal('volume' in migrated.profile, false);
  assert.equal(migrated.profile.volumeDb, null);
  assert.equal(migrated.profile.volumeDb === 0.8 || migrated.profile.volumeDb === -0.8, false);
  // Values still legal under the P15 limits are kept.
  assert.equal(migrated.profile.speechRate, 1.25);
  // Legacy deliveryLeadMs 250 is below the protocol minimum 300 -> follow server default.
  assert.equal(migrated.profile.deliveryLeadMs, null);
  // Not quarantined: the file is still there.
  assert.equal(await readRaw(dir, 'settings.json').then(() => true), true);
  assert.deepEqual(await dirNames(dir), ['settings.json']);

  // Legacy speechRate in (1.5, 2] (legal under the old 0.5..2 range) -> null;
  // legacy deliveryLeadMs 0 (old default) -> null; legacy volume 0.3 -> dropped.
  const legacy2 = { ...legacy, profile: { ...legacy.profile, speechRate: 1.8, volume: 0.3, deliveryLeadMs: 0 } };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(legacy2));
  const migrated2 = await new JsonStore({ dataDir: dir }).loadSettings();
  assert.equal(migrated2.profile.speechRate, null);
  assert.equal(migrated2.profile.volumeDb, null);
  assert.equal(migrated2.profile.deliveryLeadMs, null);
  assert.equal('volume' in migrated2.profile, false);
  assert.equal(migrated2.profile.personaName, '旧配置');

  // A legacy deliveryLeadMs that is still in the new range is kept; an explicit
  // volumeDb is kept and legacy volume dropped in the same file.
  const legacy3 = { ...legacy, profile: { ...legacy.profile, speechRate: 1.5, volume: 0.5, volumeDb: -6, deliveryLeadMs: 780 } };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(legacy3));
  const migrated3 = await new JsonStore({ dataDir: dir }).loadSettings();
  assert.equal(migrated3.profile.speechRate, 1.5);
  assert.equal(migrated3.profile.volumeDb, -6);
  assert.equal(migrated3.profile.deliveryLeadMs, 780);
  assert.equal('volume' in migrated3.profile, false);

  // Truly out-of-range stored values are still treated as corrupt and quarantined.
  const corrupt = {
    ...structuredClone(DEFAULT_SETTINGS),
    profile: { ...structuredClone(DEFAULT_SETTINGS.profile), volumeDb: 99 },
  };
  const corruptText = JSON.stringify(corrupt);
  await fs.writeFile(path.join(dir, 'settings.json'), corruptText);
  const fallback = await new JsonStore({ dataDir: dir, now: () => fixedNow }).loadSettings();
  assert.deepEqual(fallback, DEFAULT_SETTINGS);
  assert.equal(await readText(dir, `settings.json.corrupt-${fixedNow}`), corruptText);
});

test('settings.sessionCreatePermission: default auto, missing field defaults to auto, illegal values normalize to auto, all three modes round-trip', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });

  assert.equal(DEFAULT_SETTINGS.sessionCreatePermission, 'auto');
  assert.deepEqual([...SESSION_CREATE_PERMISSION_MODES], ['auto', 'workspace-write', 'default']);
  assert.equal(normalizeSessionCreatePermission('auto'), 'auto');
  assert.equal(normalizeSessionCreatePermission('workspace-write'), 'workspace-write');
  assert.equal(normalizeSessionCreatePermission('default'), 'default');
  for (const bad of [undefined, null, 42, true, {}, [], '', 'bogus', 'AUTO', ' workspace-write ']) {
    assert.equal(normalizeSessionCreatePermission(bad), 'auto', `illegal value ${JSON.stringify(bad)}`);
  }

  // Older settings files without the field take the default 'auto'.
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ allowedSessionIds: ['s1'] }));
  const merged = await store.loadSettings();
  assert.equal(merged.sessionCreatePermission, 'auto');
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'valid partial file is not quarantined');

  // An illegal stored value normalizes to 'auto' instead of corrupting the file.
  const illegalStored = { ...structuredClone(DEFAULT_SETTINGS), sessionCreatePermission: 'bogus' };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(illegalStored));
  const normalized = await store.loadSettings();
  assert.equal(normalized.sessionCreatePermission, 'auto');
  assert.equal(await fileExists(path.join(dir, 'settings.json')), true);
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'illegal value is normalized, not quarantined');

  // validateSettings normalizes in place (never throws for this field).
  for (const bad of ['bogus', '', 'AUTO', null, 42, true, {}, []]) {
    const candidate = structuredClone(DEFAULT_SETTINGS);
    candidate.sessionCreatePermission = bad;
    assert.doesNotThrow(() => validateSettings(candidate));
    assert.equal(candidate.sessionCreatePermission, 'auto');
  }

  // saveSettings normalizes an illegal value and persists 'auto'.
  const savedIllegal = await store.saveSettings({ ...structuredClone(DEFAULT_SETTINGS), sessionCreatePermission: 'whatever' });
  assert.equal(savedIllegal.sessionCreatePermission, 'auto');
  assert.equal((await store.loadSettings()).sessionCreatePermission, 'auto');
  assert.equal((await readRaw(dir, 'settings.json')).sessionCreatePermission, 'auto');

  // All three documented modes round-trip through disk and a fresh store.
  for (const mode of ['auto', 'workspace-write', 'default']) {
    const custom = structuredClone(DEFAULT_SETTINGS);
    custom.sessionCreatePermission = mode;
    const saved = await store.saveSettings(custom);
    assert.equal(saved.sessionCreatePermission, mode);
    assert.equal((await store.loadSettings()).sessionCreatePermission, mode);
    assert.equal((await readRaw(dir, 'settings.json')).sessionCreatePermission, mode);
    const other = new JsonStore({ dataDir: dir });
    try {
      assert.equal((await other.loadSettings()).sessionCreatePermission, mode);
    } finally {
      await other.dispose();
    }
  }
});

test('settings.sessionCreatePreset: default standard, missing field defaults to standard, illegal values normalize to standard, both values round-trip and merge partially', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });

  assert.equal(DEFAULT_SETTINGS.sessionCreatePreset, 'standard');
  assert.deepEqual([...SESSION_CREATE_PRESETS], ['standard', 'default']);
  assert.equal(normalizeSessionCreatePreset('standard'), 'standard');
  assert.equal(normalizeSessionCreatePreset('default'), 'default');
  for (const bad of [undefined, null, 42, true, {}, [], '', 'bogus', 'STANDARD', ' standard ']) {
    assert.equal(normalizeSessionCreatePreset(bad), 'standard', `illegal value ${JSON.stringify(bad)}`);
  }

  // Older settings files without the field take the default 'standard'.
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ allowedSessionIds: ['s1'] }));
  const merged = await store.loadSettings();
  assert.equal(merged.sessionCreatePreset, 'standard');
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'valid partial file is not quarantined');

  // An illegal stored value normalizes to 'standard' instead of corrupting the file.
  const illegalStored = { ...structuredClone(DEFAULT_SETTINGS), sessionCreatePreset: 'bogus' };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(illegalStored));
  const normalized = await store.loadSettings();
  assert.equal(normalized.sessionCreatePreset, 'standard');
  assert.equal(await fileExists(path.join(dir, 'settings.json')), true);
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'illegal value is normalized, not quarantined');

  // validateSettings normalizes in place (never throws for this field).
  for (const bad of ['bogus', '', 'STANDARD', null, 42, true, {}, []]) {
    const candidate = structuredClone(DEFAULT_SETTINGS);
    candidate.sessionCreatePreset = bad;
    assert.doesNotThrow(() => validateSettings(candidate));
    assert.equal(candidate.sessionCreatePreset, 'standard');
  }

  // saveSettings normalizes an illegal value and persists 'standard'.
  const savedIllegal = await store.saveSettings({ ...structuredClone(DEFAULT_SETTINGS), sessionCreatePreset: 'whatever' });
  assert.equal(savedIllegal.sessionCreatePreset, 'standard');
  assert.equal((await store.loadSettings()).sessionCreatePreset, 'standard');
  assert.equal((await readRaw(dir, 'settings.json')).sessionCreatePreset, 'standard');

  // A partial settings update (missing field) keeps the stored non-default value.
  await store.saveSettings({ ...structuredClone(DEFAULT_SETTINGS), sessionCreatePreset: 'default' });
  const mergedPartial = await store.loadSettings();
  assert.equal(mergedPartial.sessionCreatePreset, 'default');

  // Both documented values round-trip through disk and a fresh store.
  for (const preset of ['standard', 'default']) {
    const custom = structuredClone(DEFAULT_SETTINGS);
    custom.sessionCreatePreset = preset;
    const saved = await store.saveSettings(custom);
    assert.equal(saved.sessionCreatePreset, preset);
    assert.equal((await store.loadSettings()).sessionCreatePreset, preset);
    assert.equal((await readRaw(dir, 'settings.json')).sessionCreatePreset, preset);
    const other = new JsonStore({ dataDir: dir });
    try {
      assert.equal((await other.loadSettings()).sessionCreatePreset, preset);
    } finally {
      await other.dispose();
    }
  }
});

test('settings.llmReview: defaults, missing field, illegal values, partial objects merge with defaults and round-trip', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  const DEFAULTS = { model: 'moss', watchdog: 'off', prevoice: 'off' };

  assert.deepEqual(DEFAULT_SETTINGS.llmReview, DEFAULTS);
  assert.deepEqual([...LLM_REVIEW_MODELS], ['moss', 'dsh-auxiliary']);
  assert.deepEqual([...LLM_REVIEW_MODES], ['off', 'shadow', 'on']);

  // Non-objects and unknown values fall back to the full defaults.
  for (const bad of [undefined, null, 42, true, [], '', 'bogus', 'MOSS']) {
    assert.deepEqual(normalizeLlmReviewSettings(bad), DEFAULTS, `illegal value ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(normalizeLlmReviewSettings({}), DEFAULTS);

  // Partial objects merge field-by-field over the defaults.
  assert.deepEqual(normalizeLlmReviewSettings({ model: 'dsh-auxiliary' }), {
    model: 'dsh-auxiliary',
    watchdog: 'off',
    prevoice: 'off',
  });
  assert.deepEqual(normalizeLlmReviewSettings({ watchdog: 'shadow' }), {
    model: 'moss',
    watchdog: 'shadow',
    prevoice: 'off',
  });
  assert.deepEqual(normalizeLlmReviewSettings({ prevoice: 'on' }), {
    model: 'moss',
    watchdog: 'off',
    prevoice: 'on',
  });
  assert.deepEqual(
    normalizeLlmReviewSettings({ model: 'bogus', watchdog: 'on', prevoice: 'bogus' }),
    { model: 'moss', watchdog: 'on', prevoice: 'off' },
  );
  assert.deepEqual(normalizeLlmReviewSettings({ model: 42, watchdog: true, prevoice: [] }), DEFAULTS);

  // Older settings files without the field take the defaults.
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ allowedSessionIds: ['s1'] }));
  const merged = await store.loadSettings();
  assert.deepEqual(merged.llmReview, DEFAULTS);
  assert.deepEqual(await dirNames(dir), ['settings.json'], 'valid partial file is not quarantined');

  // A partial stored object is merged with the defaults, not quarantined.
  await fs.writeFile(
    path.join(dir, 'settings.json'),
    JSON.stringify({ ...structuredClone(DEFAULT_SETTINGS), llmReview: { watchdog: 'on' } }),
  );
  const partial = await store.loadSettings();
  assert.deepEqual(partial.llmReview, { model: 'moss', watchdog: 'on', prevoice: 'off' });
  assert.deepEqual(await dirNames(dir), ['settings.json']);

  // Illegal stored values normalize instead of corrupting the file.
  for (const illegal of ['bogus', null, 42, { model: 'x', watchdog: 'y', prevoice: 'z' }]) {
    const illegalStored = { ...structuredClone(DEFAULT_SETTINGS), llmReview: illegal };
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(illegalStored));
    const normalized = await store.loadSettings();
    assert.deepEqual(normalized.llmReview, DEFAULTS, `stored ${JSON.stringify(illegal)}`);
    assert.equal(await fileExists(path.join(dir, 'settings.json')), true);
    assert.deepEqual(await dirNames(dir), ['settings.json'], 'illegal value is normalized, not quarantined');
  }

  // validateSettings normalizes in place (never throws for this field).
  for (const bad of ['bogus', '', null, 42, true, [], {}]) {
    const candidate = structuredClone(DEFAULT_SETTINGS);
    candidate.llmReview = bad;
    assert.doesNotThrow(() => validateSettings(candidate));
    assert.deepEqual(candidate.llmReview, DEFAULTS);
  }
  const partialCandidate = structuredClone(DEFAULT_SETTINGS);
  partialCandidate.llmReview = { model: 'dsh-auxiliary', watchdog: 'bogus' };
  validateSettings(partialCandidate);
  assert.deepEqual(partialCandidate.llmReview, { model: 'dsh-auxiliary', watchdog: 'off', prevoice: 'off' });

  // saveSettings normalizes an illegal value and persists the defaults.
  const savedIllegal = await store.saveSettings({ ...structuredClone(DEFAULT_SETTINGS), llmReview: 'whatever' });
  assert.deepEqual(savedIllegal.llmReview, DEFAULTS);
  assert.deepEqual((await store.loadSettings()).llmReview, DEFAULTS);
  assert.deepEqual((await readRaw(dir, 'settings.json')).llmReview, DEFAULTS);

  // Every combination round-trips through disk and a fresh store.
  for (const llmReview of [
    { model: 'moss', watchdog: 'off', prevoice: 'off' },
    { model: 'moss', watchdog: 'shadow', prevoice: 'on' },
    { model: 'dsh-auxiliary', watchdog: 'on', prevoice: 'shadow' },
    { model: 'dsh-auxiliary', watchdog: 'off', prevoice: 'on' },
  ]) {
    const custom = structuredClone(DEFAULT_SETTINGS);
    custom.llmReview = llmReview;
    const saved = await store.saveSettings(custom);
    assert.deepEqual(saved.llmReview, llmReview);
    assert.deepEqual((await store.loadSettings()).llmReview, llmReview);
    assert.deepEqual((await readRaw(dir, 'settings.json')).llmReview, llmReview);
    const other = new JsonStore({ dataDir: dir });
    try {
      assert.deepEqual((await other.loadSettings()).llmReview, llmReview);
    } finally {
      await other.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// Atomic writes + corruption recovery
// ---------------------------------------------------------------------------

test('atomic writes create nested dirs, leave no .tmp files, and flush before resolving', async (t) => {
  const dir = path.join(await makeTmp(t), 'nested', 'deeper', 'data');
  const store = makeStore(t, dir, { now: () => T });

  await store.upsert(makeTask('t1'));
  assert.equal((await fs.stat(dir)).isDirectory(), true);
  assert.deepEqual(await dirNames(dir), ['tasks.json']);
  const text = await readText(dir, 'tasks.json');
  assert.equal(text.endsWith('\n'), true);
  assert.deepEqual(JSON.parse(text), [makeTask('t1')]);

  // Many concurrent updates to the same task: the last enqueued write wins and
  // every intermediate write was atomic (no tmp leftovers, valid JSON).
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => store.upsert(makeTask('t1', { updatedAt: T + i }))),
  );
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
  assert.equal((await store.get('t1')).updatedAt, T + 11);
  assert.deepEqual(JSON.parse(await readText(dir, 'tasks.json')), [makeTask('t1', { updatedAt: T + 11 })]);

  // The write is already on disk when its promise resolves.
  await store.upsert(makeTask('t2'));
  const direct = JSON.parse(await fs.readFile(path.join(dir, 'tasks.json'), 'utf8'));
  assert.deepEqual(direct.map((task) => task.taskId), ['t1', 't2']);
});

test('corrupt JSON is quarantined and every collection falls back to its default without throwing', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  const corruptText = '{"broken": [1, 2, ';

  const writeCorrupt = async (name) => fs.writeFile(path.join(dir, name), corruptText);

  // tasks.json
  await writeCorrupt('tasks.json');
  assert.deepEqual(await store.list(), []);
  assert.equal(await fileExists(path.join(dir, 'tasks.json')), false);
  assert.equal(await readText(dir, `tasks.json.corrupt-${T}`), corruptText);
  // Quarantined once: a second read does not create another backup.
  assert.deepEqual(await store.list(), []);
  assert.equal((await fs.readdir(dir)).filter((n) => n.startsWith('tasks.json.corrupt-')).length, 1);
  assert.deepEqual((await store.upsert(makeTask('after-corrupt'))).taskId, 'after-corrupt');
  assert.equal((await store.get('after-corrupt')).taskId, 'after-corrupt');

  // settings.json
  await writeCorrupt('settings.json');
  assert.deepEqual(await store.loadSettings(), DEFAULT_SETTINGS);
  assert.equal(await readText(dir, `settings.json.corrupt-${T}`), corruptText);
  assert.equal(await fileExists(path.join(dir, 'settings.json')), false);

  // outbox.json
  await writeCorrupt('outbox.json');
  assert.deepEqual(await store.pendingAll(), []);
  assert.deepEqual(await store.pendingForDelegation('del-1'), []);
  assert.deepEqual(await store.expiredAll(), []);
  assert.deepEqual(await store.listOutbox(), []);
  assert.equal(await readText(dir, `outbox.json.corrupt-${T}`), corruptText);
  assert.equal(await store.ackByEventId('evt-x'), 0);
  assert.equal(await store.removeFrame('x'), false);

  // calls.json
  await writeCorrupt('calls.json');
  assert.deepEqual(await store.listCalls(), []);
  assert.equal(await store.getCall('c1'), undefined);
  assert.deepEqual(await store.readTranscript('c1'), []);
  assert.equal(await store.endCall('c1'), undefined);
  assert.equal(await readText(dir, `calls.json.corrupt-${T}`), corruptText);

  // tokens.json
  await writeCorrupt('tokens.json');
  assert.deepEqual(await store.listTokens(), []);
  assert.equal(await store.verifyToken('anything'), undefined);
  assert.equal(await readText(dir, `tokens.json.corrupt-${T}`), corruptText);

  // summaries.json
  await writeCorrupt('summaries.json');
  assert.deepEqual(await store.listSummaries(), []);
  assert.deepEqual(await store.pendingSummaries(), []);
  assert.equal(await store.getSummary('d1'), undefined);
  assert.equal(await readText(dir, `summaries.json.corrupt-${T}`), corruptText);

  // All collections are usable again after quarantine.
  await store.saveSettings(structuredClone(DEFAULT_SETTINGS));
  await store.append(makeFrame('f1', { createdAt: T }));
  await store.startCall({ callId: 'c1' });
  const created = await store.createToken('after-corrupt');
  await store.upsertSummary({ delegationId: 'd1', taskId: 'task-1', status: 'completed', summary: 'ok', createdAt: T });
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['after-corrupt']);
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f1']);
  assert.equal((await store.listCalls()).length, 1);
  assert.equal(typeof created.token, 'string');
  assert.equal((await store.listSummaries()).length, 1);
});

test('corrupt backups avoid overwriting an existing backup at the same timestamp', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  await fs.writeFile(path.join(dir, `tasks.json.corrupt-${T}`), 'older backup');
  await fs.writeFile(path.join(dir, 'tasks.json'), '{bad json');
  assert.deepEqual(await store.list(), []);
  assert.equal(await readText(dir, `tasks.json.corrupt-${T}`), 'older backup');
  assert.equal(await readText(dir, `tasks.json.corrupt-${T}-1`), '{bad json');
});

test('valid JSON with the wrong root shape is treated as corrupt', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  for (const name of ['tasks.json', 'outbox.json', 'calls.json', 'tokens.json', 'summaries.json']) {
    await fs.writeFile(path.join(dir, name), '{"not":"an array"}');
  }
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await store.pendingAll(), []);
  assert.deepEqual(await store.listCalls(), []);
  assert.deepEqual(await store.listTokens(), []);
  assert.deepEqual(await store.listSummaries(), []);
  for (const name of ['tasks.json', 'outbox.json', 'calls.json', 'tokens.json', 'summaries.json']) {
    assert.equal(await fileExists(path.join(dir, `${name}.corrupt-${T}`)), true, `${name} should be backed up`);
    assert.equal(await fileExists(path.join(dir, name)), false);
  }
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

test('tasks: upsert/get/list/remove with defensive copies and in-place updates', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });

  const a = makeTask('a', { status: 'running', updatedAt: T + 1 });
  const b = makeTask('b', { status: 'waiting_user', updatedAt: T + 2 });
  const returned = await store.upsert(a);
  assert.deepEqual(returned, a);
  await store.upsert(b);
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['a', 'b']);
  assert.deepEqual(await store.get('a'), a);
  assert.equal(await store.get('missing'), undefined);

  // Upserting the same id replaces in place without changing order.
  const a2 = makeTask('a', { status: 'completed', updatedAt: T + 5, result: '完成了', progress: [{ at: T + 3, text: '进行中', source: 'host' }] });
  await store.upsert(a2);
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['a', 'b']);
  assert.deepEqual(await store.get('a'), a2);
  assert.deepEqual(await readRaw(dir, 'tasks.json'), [a2, b]);

  // Returned records are copies: mutating them cannot corrupt the store.
  const got = await store.get('a');
  got.status = 'failed';
  got.progress.push({ at: T + 9, text: '伪造', source: 'host' });
  const listed = await store.list();
  listed.pop();
  listed[0].status = 'cancelled';
  assert.equal((await store.get('a')).status, 'completed');
  assert.equal((await store.list()).length, 2);
  assert.equal((await store.get('a')).progress.length, 1);

  // Invalid task input is rejected without writing.
  const before = await readText(dir, 'tasks.json');
  await assert.rejects(store.upsert({ ...makeTask('bad'), status: 'bogus' }), TypeError);
  await assert.rejects(store.upsert({ ...makeTask('bad'), taskId: '' }), TypeError);
  await assert.rejects(store.upsert({ ...makeTask('bad'), progress: null }), TypeError);
  await assert.rejects(store.upsert({ ...makeTask('bad'), updatedAt: NaN }), TypeError);
  assert.equal(await readText(dir, 'tasks.json'), before);

  assert.equal(await store.remove('a'), true);
  assert.equal(await store.remove('a'), false);
  assert.equal(await store.get('a'), undefined);
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['b']);
  assert.deepEqual(await readRaw(dir, 'tasks.json'), [b]);
});

test('tasks rolling limit evicts only the oldest terminal tasks by updatedAt', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { limits: { maxTasks: 3 }, now: () => T });
  const ids = async () => (await store.list()).map((task) => task.taskId);

  await store.upsert(makeTask('a', { status: 'running', updatedAt: T + 10 })); // active, oldest timestamp
  await store.upsert(makeTask('b', { status: 'completed', updatedAt: T + 20 }));
  await store.upsert(makeTask('c', { status: 'failed', updatedAt: T + 30 }));
  assert.deepEqual(await ids(), ['a', 'b', 'c']);

  await store.upsert(makeTask('d', { status: 'cancelled', updatedAt: T + 25 }));
  // Terminal candidates: b(20), c(30), d(25); active a(10) must survive.
  assert.deepEqual(await ids(), ['a', 'c', 'd']);
  assert.deepEqual((await readRaw(dir, 'tasks.json')).map((task) => task.taskId), ['a', 'c', 'd']);

  // ambiguous is terminal too: an older ambiguous record is the eviction victim.
  await store.upsert(makeTask('e', { status: 'ambiguous', updatedAt: T + 5 }));
  assert.deepEqual(await ids(), ['a', 'c', 'd']); // e(5) itself was the oldest terminal

  // A newer ambiguous record survives while it displaces an older terminal.
  await store.upsert(makeTask('e2', { status: 'ambiguous', updatedAt: T + 40 }));
  assert.deepEqual(await ids(), ['a', 'c', 'e2']); // d(25) was the oldest terminal

  // waiting_* / queued count as active.
  await store.upsert(makeTask('f', { status: 'waiting_credential', updatedAt: T + 1 }));
  assert.deepEqual(await ids(), ['a', 'e2', 'f']); // c(30) was the oldest terminal

  // The remaining ambiguous record is now the oldest terminal and gets evicted.
  await store.upsert(makeTask('g', { status: 'queued', updatedAt: T + 2 }));
  assert.deepEqual(await ids(), ['a', 'f', 'g']);

  // All active above the cap: keep everything.
  await store.upsert(makeTask('i', { status: 'running', updatedAt: T + 3 }));
  assert.deepEqual(await ids(), ['a', 'f', 'g', 'i']);

  // A newly added terminal record is the only eviction candidate and goes first.
  await store.upsert(makeTask('h', { status: 'completed', updatedAt: T + 0.5 }));
  assert.deepEqual(await ids(), ['a', 'f', 'g', 'i']);
  assert.equal((await readRaw(dir, 'tasks.json')).length, 4);

  // Saving an active task updates its timestamp without losing records.
  await store.upsert(makeTask('f', { status: 'running', updatedAt: T + 100 }));
  assert.deepEqual((await ids()).sort(), ['a', 'f', 'g', 'i']);
});

test('tasks rolling limit breaks updatedAt ties by evicting the earlier record first', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { limits: { maxTasks: 2 }, now: () => T });
  await store.upsert(makeTask('t1', { status: 'completed', updatedAt: T + 50 }));
  await store.upsert(makeTask('t2', { status: 'failed', updatedAt: T + 50 }));
  await store.upsert(makeTask('t3', { status: 'completed', updatedAt: T + 50 }));
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['t2', 't3']);
});

test('tasks default rolling cap is 500 (seeded at the real boundary)', async (t) => {
  const dir = await makeTmp(t);
  const seeded = Array.from({ length: 500 }, (_, i) =>
    makeTask(`seed-${String(i).padStart(3, '0')}`, { status: i % 2 === 0 ? 'completed' : 'failed', createdAt: T + i, updatedAt: T + i }),
  );
  await fs.writeFile(path.join(dir, 'tasks.json'), JSON.stringify(seeded));
  const store = makeStore(t, dir, { now: () => T + 1000 });

  // The new task is active with the oldest timestamp: it must still be kept.
  await store.upsert(makeTask('new-active', { status: 'running', createdAt: T, updatedAt: T }));
  const tasks = await store.list();
  assert.equal(tasks.length, 500);
  assert.equal(tasks[0].taskId, 'seed-001');
  assert.equal(tasks.some((task) => task.taskId === 'seed-000'), false);
  assert.equal(tasks.at(-1).taskId, 'new-active');
  assert.equal((await readRaw(dir, 'tasks.json')).length, 500);
  assert.deepEqual(DEFAULT_STORE_LIMITS.maxTasks, MAX_TASKS);
});

test('tasks: per-record read validation matches write validation and isolates damaged entries', async (t) => {
  const dir = await makeTmp(t);
  const validA = makeTask('good-a', { status: 'running' });
  const validB = makeTask('good-b', { status: 'completed', updatedAt: T + 5 });
  const rawTasks = [
    validA,
    { ...makeTask('bad-progress'), progress: 'not-an-array' },
    { ...makeTask('bad-delegation'), delegationId: 42 },
    { ...makeTask('bad-session'), targetSessionId: null },
    { ...makeTask('bad-created'), createdAt: 'yesterday' },
    { ...makeTask('bad-updated'), updatedAt: Infinity },
    { ...makeTask('bad-status'), status: 'mystery' },
    { ...makeTask(''), taskId: '' },
    null,
    7,
    validB,
  ];
  await fs.writeFile(path.join(dir, 'tasks.json'), JSON.stringify(rawTasks));
  const store = makeStore(t, dir, { now: () => T });

  // The file is not quarantined: valid siblings survive and damaged entries are dropped.
  assert.deepEqual((await store.list()).map((task) => task.taskId), ['good-a', 'good-b']);
  assert.deepEqual(await store.get('good-a'), validA);
  assert.equal(await store.get('bad-progress'), undefined);
  assert.equal(await fileExists(path.join(dir, 'tasks.json')), true);
  assert.equal((await fs.readdir(dir)).some((name) => name.includes('.corrupt-')), false);

  // The next write persists the cleaned collection.
  await store.upsert(makeTask('good-c', { status: 'queued' }));
  assert.deepEqual((await readRaw(dir, 'tasks.json')).map((task) => task.taskId), ['good-a', 'good-b', 'good-c']);
});

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

test('outbox: append, pending order/filter, upsert by id, ack deletion and removeFrame', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  const f1 = makeFrame('f1', { createdAt: T });
  const f2 = makeFrame('f2', { createdAt: T + 1, tries: 0, status: 'in_progress', kind: 'thinking' });
  const f3 = makeFrame('f3', { delegationId: 'del-2', createdAt: T + 2, kind: 'final' });

  const stored1 = await store.append(f1);
  assert.deepEqual(stored1, f1);
  await store.append(f2);
  await store.append(f3);

  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f1', 'f2', 'f3']);
  assert.deepEqual(await store.pendingForDelegation('del-1'), [f1, f2]);
  assert.deepEqual(await store.pendingForDelegation('del-2'), [f3]);
  assert.deepEqual(await store.pendingForDelegation('del-unknown'), []);
  assert.deepEqual((await store.listOutbox()).map((frame) => frame.id), ['f1', 'f2', 'f3']);
  assert.deepEqual(await store.expiredAll(), []);

  // Returned frames are copies.
  const pending = await store.pendingAll();
  pending[0].content = 'mutated';
  pending[0].tries = 99;
  pending.pop();
  assert.equal((await store.pendingAll()).length, 3);
  assert.deepEqual((await store.pendingAll())[0], f1);

  // Re-appending the same id updates tries in place (no duplicate, same order).
  const f2Updated = { ...f2, tries: 2, status: 'completed' };
  const returned = await store.append(f2Updated);
  assert.equal(returned.tries, 2);
  const afterUpdate = await store.pendingAll();
  assert.deepEqual(afterUpdate.map((frame) => frame.id), ['f1', 'f2', 'f3']);
  assert.deepEqual(afterUpdate[1], f2Updated);
  assert.equal((await readRaw(dir, 'outbox.json')).length, 3);

  // Caller-supplied ackedAt/expiredAt are never stored by append.
  const f4 = makeFrame('f4', { createdAt: T + 3 });
  const sneaky = await store.append({ ...f4, ackedAt: T, expiredAt: T });
  assert.equal('ackedAt' in sneaky, false);
  assert.equal('expiredAt' in sneaky, false);
  assert.deepEqual(Object.keys(sneaky).sort(), ['content', 'createdAt', 'delegationId', 'eventId', 'id', 'kind', 'status', 'tries']);
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f1', 'f2', 'f3', 'f4']);

  // Ack deletes immediately and is idempotent.
  assert.equal(await store.ackByEventId('evt-f1'), 1);
  assert.equal(await store.ackByEventId('evt-f1'), 0);
  assert.equal(await store.ackByEventId('evt-unknown'), 0);
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f2', 'f3', 'f4']);
  assert.deepEqual((await readRaw(dir, 'outbox.json')).map((frame) => frame.id), ['f2', 'f3', 'f4']);

  // ackByEventId removes every frame sharing the event id.
  const dupA = makeFrame('dupA', { eventId: 'evt-shared', createdAt: T + 4 });
  const dupB = makeFrame('dupB', { eventId: 'evt-shared', createdAt: T + 5 });
  await store.append(dupA);
  await store.append(dupB);
  assert.equal(await store.ackByEventId('evt-shared'), 2);
  assert.equal((await store.pendingAll()).some((frame) => frame.eventId === 'evt-shared'), false);

  // removeFrame removes a single frame by its own id.
  assert.equal(await store.removeFrame('f3'), true);
  assert.equal(await store.removeFrame('f3'), false);
  assert.equal(await store.removeFrame('missing'), false);
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f2', 'f4']);
  assert.deepEqual((await readRaw(dir, 'outbox.json')).map((frame) => frame.id), ['f2', 'f4']);
  // `remove` belongs to tasks; the outbox uses removeFrame.
  assert.equal(typeof store.removeFrame, 'function');
  assert.equal(typeof store.remove, 'function');

  // Invalid frame input is rejected without touching the file.
  const before = await readText(dir, 'outbox.json');
  await assert.rejects(store.append({ ...f4, id: '' }), TypeError);
  await assert.rejects(store.append({ ...f4, kind: 'unknown' }), TypeError);
  await assert.rejects(store.append({ ...f4, status: 'expired' }), TypeError);
  await assert.rejects(store.append({ ...f4, tries: 'many' }), TypeError);
  await assert.rejects(store.append({ ...f4, content: null }), TypeError);
  await assert.rejects(store.append({ ...f4, createdAt: NaN }), TypeError);
  assert.equal(await readText(dir, 'outbox.json'), before);
});

test('outbox: unacked frames older than 30 days become minimal expired records and leave pending()', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });

  const fresh = makeFrame('a', { createdAt: T, content: '保留内容 A' });
  const old = makeFrame('b', { createdAt: T - OUTBOX_TTL_MS - 1, delegationId: 'del-old', content: '旧内容'.repeat(200) });
  const edge = makeFrame('e', { createdAt: T - OUTBOX_TTL_MS, delegationId: 'del-edge', content: '边界旧内容' });
  const young = makeFrame('c', { createdAt: T - OUTBOX_TTL_MS + 1, content: '保留内容 C' });

  await store.append(fresh);
  await store.append(old);
  await store.append(edge);
  await store.append(young);

  // old (31 days) and edge (exactly 30 days) are expired; young is 1ms inside the window.
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['a', 'c']);
  assert.deepEqual(await store.pendingForDelegation('del-old'), []);
  assert.deepEqual(await store.pendingForDelegation('del-edge'), []);
  assert.deepEqual((await store.pendingForDelegation('del-1')).map((frame) => frame.id), ['a', 'c']);

  const expired = await store.expiredAll();
  assert.deepEqual(expired.map((frame) => frame.id), ['b', 'e']);
  for (const frame of expired) {
    assert.equal(frame.expiredAt, T);
    assert.equal(frame.content, '');
    assert.equal('ackedAt' in frame, false);
    assert.deepEqual(Object.keys(frame).sort(), [
      'content', 'createdAt', 'delegationId', 'eventId', 'expiredAt', 'id', 'kind', 'status', 'tries',
    ]);
  }

  // On disk the expired frames keep only summary-minimal fields.
  let raw = await readRaw(dir, 'outbox.json');
  const rawB = raw.find((frame) => frame.id === 'b');
  assert.deepEqual(rawB, {
    id: 'b', eventId: 'evt-b', delegationId: 'del-old', kind: 'commentary', status: 'completed',
    createdAt: T - OUTBOX_TTL_MS - 1, tries: 0, content: '', expiredAt: T,
  });
  assert.equal(raw.find((frame) => frame.id === 'a').content, '保留内容 A');
  assert.equal(raw.find((frame) => frame.id === 'c').content, '保留内容 C');
  assert.equal('expiredAt' in raw.find((frame) => frame.id === 'a'), false);

  // Advancing the clock expires the previously-inside-window frame too.
  clock = T + 1000;
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['a']);
  const expiredLater = await store.expiredAll();
  assert.deepEqual(expiredLater.map((frame) => frame.id), ['b', 'e', 'c']);
  assert.equal(expiredLater.find((frame) => frame.id === 'c').expiredAt, T + 1000);
  assert.equal(expiredLater.find((frame) => frame.id === 'c').content, '');
  raw = await readRaw(dir, 'outbox.json');
  assert.equal(raw.find((frame) => frame.id === 'c').content, '');
  assert.equal(raw.find((frame) => frame.id === 'c').expiredAt, T + 1000);
  assert.equal(raw.find((frame) => frame.id === 'a').content, '保留内容 A');

  // Acking an expired frame still deletes it physically.
  assert.equal(await store.ackByEventId('evt-b'), 1);
  raw = await readRaw(dir, 'outbox.json');
  assert.equal(raw.some((frame) => frame.id === 'b'), false);

  // removeFrame works on expired frames as well.
  assert.equal(await store.removeFrame('e'), true);
  assert.equal(await store.removeFrame('a'), true);
  assert.deepEqual((await store.listOutbox()).map((frame) => frame.id), ['c']);
  assert.deepEqual(await store.pendingAll(), []);

  // An acked frame left behind on disk (e.g. hand-edited) is dropped on the next sweep.
  const leftover = { ...makeFrame('left', { createdAt: T + 900 }), ackedAt: T + 950 };
  raw = await readRaw(dir, 'outbox.json');
  raw.push(leftover);
  await fs.writeFile(path.join(dir, 'outbox.json'), JSON.stringify(raw));
  assert.deepEqual(await store.pendingAll(), []);
  assert.equal((await readRaw(dir, 'outbox.json')).some((frame) => frame.id === 'left'), false);
});

test('outbox rolling cap evicts oldest pending first, and oldest expired before any pending', async (t) => {
  const dir = await makeTmp(t);
  let clock = 10_000;
  const store = makeStore(t, dir, { now: () => clock, limits: { maxOutboxFrames: 3, outboxTtlMs: 1000 } });

  for (const id of ['p1', 'p2', 'p3', 'p4']) {
    await store.append(makeFrame(id, { createdAt: clock }));
  }
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['p2', 'p3', 'p4']);
  assert.equal((await store.listOutbox()).length, 3);

  clock += 2000;
  assert.deepEqual(await store.pendingAll(), []); // p2,p3,p4 are now expired and persisted as such
  const rawExpired = await readRaw(dir, 'outbox.json');
  assert.deepEqual(rawExpired.map((frame) => frame.expiredAt), [clock, clock, clock]);

  // Adding a fresh frame when all three are expired evicts the oldest expired one.
  await store.append(makeFrame('f5', { createdAt: clock }));
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f5']);
  assert.deepEqual((await store.expiredAll()).map((frame) => frame.id), ['p3', 'p4']);
  assert.deepEqual((await store.listOutbox()).map((frame) => frame.id), ['p3', 'p4', 'f5']);

  // Another fresh frame evicts expired p3 before touching pending f5.
  await store.append(makeFrame('f6', { createdAt: clock }));
  assert.deepEqual((await store.listOutbox()).map((frame) => frame.id), ['p4', 'f5', 'f6']);
  assert.deepEqual((await store.pendingAll()).map((frame) => frame.id), ['f5', 'f6']);
  assert.deepEqual((await store.expiredAll()).map((frame) => frame.id), ['p4']);
});

test('outbox: append of an already-stale frame returns the post-sweep minimal object', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  const stale = makeFrame('stale', { createdAt: T - OUTBOX_TTL_MS - 1, content: '旧内容不应返回', delegationId: 'del-stale' });
  const returned = await store.append(stale);
  assert.equal(returned.id, 'stale');
  assert.equal(returned.content, '');
  assert.equal(returned.expiredAt, T);
  assert.equal('ackedAt' in returned, false);
  // It is not pending and the persisted copy matches what append returned.
  assert.deepEqual(await store.pendingAll(), []);
  assert.deepEqual((await store.expiredAll()).map((frame) => frame.id), ['stale']);
  assert.deepEqual(await store.listOutbox(), [returned]);
  assert.deepEqual((await readRaw(dir, 'outbox.json'))[0], returned);

  // A fresh frame still returns its full content.
  const fresh = makeFrame('fresh', { createdAt: T, content: '保留' });
  assert.deepEqual(await store.append(fresh), fresh);
});

test('outbox default rolling cap is 2000 (seeded at the real boundary)', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  const seeded = Array.from({ length: 2000 }, (_, i) =>
    makeFrame(`seed-${String(i).padStart(4, '0')}`, { createdAt: T - 100_000 + i }),
  );
  await fs.writeFile(path.join(dir, 'outbox.json'), JSON.stringify(seeded));

  await store.append(makeFrame('newest', { createdAt: T + 10 }));
  const all = await store.listOutbox();
  assert.equal(all.length, 2000);
  assert.equal(all[0].id, 'seed-0001');
  assert.equal(all.at(-1).id, 'newest');
  assert.equal(all.some((frame) => frame.id === 'seed-0000'), false);
  assert.equal((await store.pendingAll()).length, 2000);
  assert.equal((await readRaw(dir, 'outbox.json')).length, 2000);
});

// ---------------------------------------------------------------------------
// Gateway tokens
// ---------------------------------------------------------------------------

test('tokens: createToken returns plaintext once and only the sha256 hash is stored', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });

  const created = await store.createToken('我的手机');
  assert.match(created.token, /^mlg_[A-Za-z0-9_-]{40,}$/);
  assert.equal(created.record.id.length > 0, true);
  assert.equal(created.record.tokenHash, sha256Hex(created.token));
  assert.match(created.record.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(created.record.label, '我的手机');
  assert.equal(created.record.createdAt, T);
  assert.equal(created.record.revokedAt, undefined);
  assert.equal('token' in created.record, false);

  const rawText = await readText(dir, 'tokens.json');
  const raw = JSON.parse(rawText);
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0], created.record);
  assert.equal(rawText.includes(created.token), false, 'plaintext token must never be persisted');
  assert.equal(rawText.includes(created.token.slice(4)), false);
  assert.equal(rawText.includes('mlg_'), false);
  assert.equal(rawText.includes(created.record.tokenHash), true);
  assert.equal(raw[0].tokenHash === created.token, false);

  // listTokens exposes metadata only, across store instances.
  const listed = await store.listTokens();
  assert.deepEqual(listed, [created.record]);
  assert.equal(JSON.stringify(listed).includes(created.token), false);

  // verifyToken hashes the presented token and finds the active record.
  assert.deepEqual(await store.verifyToken(created.token), created.record);
  assert.equal(await store.verifyToken(`${created.token}x`), undefined);
  assert.equal(await store.verifyToken(created.token.slice(0, -1)), undefined);
  assert.equal(await store.verifyToken(''), undefined);
  assert.equal(await store.verifyToken(undefined), undefined);

  // Labels: default and trimming.
  clock = T + 10;
  const second = await store.createToken();
  assert.equal(second.record.label, 'default');
  assert.equal(second.record.createdAt, T + 10);
  assert.notEqual(second.token, created.token);
  assert.notEqual(second.record.id, created.record.id);
  assert.match(second.token, /^mlg_/);
  const third = await store.createToken('   ');
  assert.equal(third.record.label, 'default');
  assert.equal((await store.listTokens()).length, 3);

  // A fresh instance reads the same hashes and can verify.
  const reopened = new JsonStore({ dataDir: dir });
  assert.deepEqual(await reopened.verifyToken(second.token), second.record);
  await reopened.dispose();
});

test('tokens: revoke disables verification, keeps the record, and removeToken deletes it', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });
  const a = await store.createToken('平板');
  const b = await store.createToken('备用机');

  clock = T + 500;
  assert.equal(await store.revokeToken(a.record.id, clock), true);
  assert.equal(await store.verifyToken(a.token), undefined);
  assert.deepEqual(await store.verifyToken(b.token), b.record);

  // Revoking again is idempotent and keeps the first revocation timestamp.
  clock = T + 900;
  assert.equal(await store.revokeToken(a.record.id, clock), true);
  // H-2: revoked records are hidden by default; audit mode still returns them.
  assert.deepEqual((await store.listTokens()).map((record) => record.id), [b.record.id]);
  const listed = await store.listTokens({ includeRevoked: true });
  const revoked = listed.find((record) => record.id === a.record.id);
  assert.equal(revoked.revokedAt, T + 500);
  assert.equal(revoked.tokenHash, a.record.tokenHash);
  assert.equal(listed.length, 2);
  assert.equal(await store.revokeToken('no-such-id'), false);

  // Revocation is persisted.
  const reopened = new JsonStore({ dataDir: dir });
  assert.equal(await reopened.verifyToken(a.token), undefined);
  assert.deepEqual(await reopened.verifyToken(b.token), b.record);
  await reopened.dispose();

  // Removal deletes the record entirely; the other token keeps working.
  assert.equal(await store.removeToken(a.record.id), true);
  assert.equal(await store.removeToken(a.record.id), false);
  assert.deepEqual((await store.listTokens()).map((record) => record.id), [b.record.id]);
  assert.deepEqual(await store.verifyToken(b.token), b.record);
  assert.equal(await store.verifyToken(a.token), undefined);

  // Revoked token stays revoked after reload.
  await store.revokeToken(b.record.id, T + 1000);
  assert.equal(await store.verifyToken(b.token), undefined);
  const raw = await readRaw(dir, 'tokens.json');
  assert.equal(raw.length, 1);
  assert.equal(raw[0].revokedAt, T + 1000);
  assert.equal((await readText(dir, 'tokens.json')).includes(b.token), false);

  await assert.rejects(store.createToken(42), TypeError);
});

test('tokens H-2: createToken ttlMs sets expiresAt; expired tokens are rejected and hidden; audit/remove still work', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });

  // Long-lived tokens have no expiresAt (unchanged default behaviour).
  const permanent = await store.createToken('permanent');
  assert.equal(permanent.record.expiresAt, undefined);

  // A TTL token carries expiresAt = createdAt + ttlMs.
  const short = await store.createToken('pairing', { ttlMs: 15 * 60_000 });
  assert.equal(short.record.createdAt, T);
  assert.equal(short.record.expiresAt, T + 15 * 60_000);
  assert.deepEqual(await store.verifyToken(short.token), short.record);

  // 1 ms before expiry it is still valid and listed.
  clock = T + 15 * 60_000 - 1;
  assert.deepEqual(await store.verifyToken(short.token), short.record);
  assert.deepEqual((await store.listTokens()).map((record) => record.id), [permanent.record.id, short.record.id]);

  // At expiresAt verifyToken rejects immediately and listTokens hides it.
  clock = T + 15 * 60_000;
  assert.equal(await store.verifyToken(short.token), undefined);
  assert.deepEqual(await store.verifyToken(permanent.token), permanent.record);
  assert.deepEqual((await store.listTokens()).map((record) => record.id), [permanent.record.id]);
  // Audit options keep expired records visible.
  assert.deepEqual((await store.listTokens({ includeExpired: true })).map((record) => record.id), [permanent.record.id, short.record.id]);
  assert.deepEqual((await store.listTokens({ includeRevoked: true, includeExpired: true })).map((record) => record.id).sort(), [permanent.record.id, short.record.id].sort());

  // expiresAt survives a reload from tokens.json.
  const reopened = new JsonStore({ dataDir: dir, now: () => clock });
  assert.equal(await reopened.verifyToken(short.token), undefined);
  const raw = JSON.parse(await readText(dir, 'tokens.json'));
  assert.equal(raw.find((record) => record.id === short.record.id).expiresAt, T + 15 * 60_000);
  await reopened.dispose();

  // An explicit early revocation wins over the TTL.
  const second = await store.createToken('second', { ttlMs: 60_000 });
  assert.equal(await store.revokeToken(second.record.id), true);
  assert.equal(await store.verifyToken(second.token), undefined);
  assert.deepEqual((await store.listTokens()).map((record) => record.id), [permanent.record.id]);

  // Invalid ttlMs values are rejected, never coerced.
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '60000', null]) {
    await assert.rejects(store.createToken('bad', { ttlMs }), TypeError, String(ttlMs));
  }
  assert.equal((await store.listTokens({ includeRevoked: true, includeExpired: true })).length, 3, 'rejected ttlMs must not persist tokens');

  // removeToken deletes an expired record too (audit still sees it before removal).
  assert.equal(await store.removeToken(short.record.id), true);
  assert.equal((await store.listTokens({ includeRevoked: true, includeExpired: true })).some((record) => record.id === short.record.id), false);
});

// ---------------------------------------------------------------------------
// Calls + transcripts
// ---------------------------------------------------------------------------

test('calls: start/update/end, append-only JSONL transcripts, and reload persistence', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });

  const call = await store.startCall({ callId: 'call-1', targetSessionIds: ['session-a'], taskIds: ['task-1'] });
  assert.deepEqual(call, {
    callId: 'call-1',
    startedAt: T,
    targetSessionIds: ['session-a'],
    taskIds: ['task-1'],
    transcriptPath: 'transcripts/call-1.jsonl',
  });
  assert.equal('endedAt' in call, false);
  assert.deepEqual(await readRaw(dir, 'calls.json'), [call]);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'call-1.jsonl')), true);
  assert.equal(await readText(dir, 'transcripts/call-1.jsonl'), '');
  assert.deepEqual(await store.readTranscript('call-1'), []);

  // Append user / assistant / system lines; taskId and at are optional.
  clock = T + 10;
  const line1 = await store.appendTranscript('call-1', { role: 'user', text: '帮我看一下部署状态' });
  assert.deepEqual(line1, { at: T + 10, role: 'user', text: '帮我看一下部署状态' });
  clock = T + 20;
  const line2 = await store.appendTranscript('call-1', { role: 'assistant', text: '好的，正在查询。', taskId: 'task-1' });
  assert.deepEqual(line2, { at: T + 20, role: 'assistant', text: '好的，正在查询。', taskId: 'task-1' });
  const line3 = await store.appendTranscript('call-1', { role: 'system', text: '任务已完成', at: T + 30 });
  assert.deepEqual(line3, { at: T + 30, role: 'system', text: '任务已完成' });

  const transcript = await store.readTranscript('call-1');
  assert.deepEqual(transcript, [line1, line2, line3]);
  const rawJsonl = await readText(dir, 'transcripts/call-1.jsonl');
  assert.equal(rawJsonl.endsWith('\n'), true);
  const rawLines = rawJsonl.trimEnd().split('\n');
  assert.equal(rawLines.length, 3);
  assert.deepEqual(rawLines.map((rawLine) => JSON.parse(rawLine)), [line1, line2, line3]);
  assert.deepEqual(Object.keys(JSON.parse(rawLines[0])), ['at', 'role', 'text']);
  assert.deepEqual(Object.keys(JSON.parse(rawLines[1])), ['at', 'role', 'text', 'taskId']);

  // Update index metadata and end the call.
  clock = T + 40;
  const updated = await store.updateCall('call-1', { targetSessionIds: ['session-a', 'session-b'], taskIds: ['task-1', 'task-2'] });
  assert.deepEqual(updated.targetSessionIds, ['session-a', 'session-b']);
  assert.deepEqual(updated.taskIds, ['task-1', 'task-2']);
  assert.equal(updated.startedAt, T);
  assert.deepEqual(await store.updateCall('missing', { taskIds: [] }), undefined);
  clock = T + 50;
  const ended = await store.endCall('call-1');
  assert.equal(ended.endedAt, T + 50);
  assert.deepEqual(ended.targetSessionIds, ['session-a', 'session-b']);
  // First endedAt wins.
  const endedAgain = await store.endCall('call-1', T + 99);
  assert.equal(endedAgain.endedAt, T + 50);
  assert.deepEqual(await store.endCall('missing'), undefined);

  // New store instance reads everything back.
  const reopened = new JsonStore({ dataDir: dir });
  assert.deepEqual(await reopened.listCalls(), [endedAgain]);
  assert.deepEqual(await reopened.getCall('call-1'), endedAgain);
  assert.deepEqual(await reopened.readTranscript('call-1'), [line1, line2, line3]);
  assert.deepEqual(await reopened.readTranscript('call-missing'), []);
  await reopened.dispose();

  // Defaults: generated callId (UUID), now() timestamp, empty arrays, created transcript file.
  clock = T + 100;
  const generated = await store.startCall();
  assert.match(generated.callId, /^[0-9a-f-]{36}$/);
  assert.equal(generated.startedAt, T + 100);
  assert.deepEqual(generated.targetSessionIds, []);
  assert.deepEqual(generated.taskIds, []);
  assert.equal(generated.transcriptPath, `transcripts/${generated.callId}.jsonl`);
  assert.equal(await fileExists(path.join(dir, 'transcripts', `${generated.callId}.jsonl`)), true);
  assert.equal((await store.listCalls()).length, 2);
});

test('calls: transcript append rejects bad input; missing/malformed transcripts are tolerated', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });
  await store.startCall({ callId: 'call-1' });
  const before = await readText(dir, 'transcripts/call-1.jsonl');

  await assert.rejects(store.appendTranscript('unknown-call', { role: 'user', text: 'hi' }), /Unknown call/);
  await assert.rejects(store.appendTranscript('call-1', { role: 'tool', text: 'hi' }), /Invalid transcript role/);
  await assert.rejects(store.appendTranscript('call-1', { role: 'user', text: 42 }), TypeError);
  await assert.rejects(store.appendTranscript('call-1', { role: 'user', text: 'hi', taskId: 5 }), TypeError);
  await assert.rejects(store.appendTranscript('call-1', { role: 'user', text: 'hi', at: NaN }), TypeError);
  await assert.rejects(store.appendTranscript('call-1', null), TypeError);
  assert.equal(await readText(dir, 'transcripts/call-1.jsonl'), before);

  // Invalid call ids / arguments are rejected before any file is touched.
  for (const callId of ['../evil', 'bad/id', 'bad\\id', '', '.hidden']) {
    await assert.rejects(store.startCall({ callId }), /Invalid callId/);
  }
  await assert.rejects(store.startCall({ startedAt: NaN }), TypeError);
  await assert.rejects(store.startCall({ targetSessionIds: ['ok', 2] }), TypeError);
  await assert.rejects(store.startCall({ taskIds: 'not-an-array' }), TypeError);
  await assert.rejects(store.updateCall('call-1', { endedAt: 'soon' }), TypeError);
  await assert.rejects(store.updateCall('call-1', { taskIds: [1] }), TypeError);
  assert.equal(await fileExists(path.join(dir, 'evil.jsonl')), false);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'evil.jsonl')), false);
  assert.equal((await store.listCalls()).length, 1);

  // Missing transcript file reads as empty.
  await fs.unlink(path.join(dir, 'transcripts', 'call-1.jsonl'));
  assert.deepEqual(await store.readTranscript('call-1'), []);

  // Malformed JSONL lines are skipped while valid lines survive.
  await fs.writeFile(
    path.join(dir, 'transcripts', 'call-1.jsonl'),
    [
      JSON.stringify({ at: T + 1, role: 'user', text: '第一行' }),
      '{not valid json',
      JSON.stringify({ at: T + 2, role: 'robot', text: 'bad role' }),
      JSON.stringify({ at: T + 3, role: 'assistant', text: '第二行', taskId: 't1' }),
      '',
      JSON.stringify({ at: T + 4, role: 'system', text: '第三行' }),
    ].join('\n'),
  );
  assert.deepEqual(await store.readTranscript('call-1'), [
    { at: T + 1, role: 'user', text: '第一行' },
    { at: T + 3, role: 'assistant', text: '第二行', taskId: 't1' },
    { at: T + 4, role: 'system', text: '第三行' },
  ]);
  assert.deepEqual(await store.readTranscript('never-started'), []);

  // removeCall deletes the index entry and the transcript file.
  assert.equal(await store.removeCall('call-1'), true);
  assert.equal(await store.removeCall('call-1'), false);
  assert.equal(await store.getCall('call-1'), undefined);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'call-1.jsonl')), false);
  assert.deepEqual(await readRaw(dir, 'calls.json'), []);
});

test('calls rolling limit removes the oldest call together with its transcript file', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock, limits: { maxCalls: 3 } });

  for (const id of ['c1', 'c2', 'c3']) {
    clock += 1;
    await store.startCall({ callId: id });
    await store.appendTranscript(id, { role: 'user', text: `hello ${id}` });
  }
  clock += 1;
  await store.startCall({ callId: 'c4' });
  await store.appendTranscript('c4', { role: 'user', text: 'hello c4' });

  assert.deepEqual((await store.listCalls()).map((call) => call.callId), ['c2', 'c3', 'c4']);
  assert.equal(await store.getCall('c1'), undefined);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'c1.jsonl')), false);
  for (const id of ['c2', 'c3', 'c4']) {
    assert.equal(await fileExists(path.join(dir, 'transcripts', `${id}.jsonl`)), true, `${id} transcript should exist`);
  }
  assert.equal((await store.readTranscript('c2')).length, 1);
  assert.equal((await store.readTranscript('c4')).length, 1);
  assert.deepEqual(await readRaw(dir, 'calls.json').then((calls) => calls.map((call) => call.callId)), ['c2', 'c3', 'c4']);

  // Eviction is by startedAt, not insertion order: an older call added later is the one dropped.
  clock = T + 100;
  await store.startCall({ callId: 'c-old', startedAt: T });
  assert.deepEqual((await store.listCalls()).map((call) => call.callId), ['c2', 'c3', 'c4']);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'c-old.jsonl')), false);
  assert.equal(await fileExists(path.join(dir, 'transcripts', 'c2.jsonl')), true);
});

test('calls default rolling cap is 200 and deletes the evicted transcript file (seeded)', async (t) => {
  const dir = await makeTmp(t);
  const transcriptsDir = path.join(dir, 'transcripts');
  await fs.mkdir(transcriptsDir, { recursive: true });
  const seeded = [];
  for (let i = 1; i <= 200; i++) {
    seeded.push({
      callId: `call-${i}`,
      startedAt: T + i,
      targetSessionIds: [],
      taskIds: [],
      transcriptPath: `transcripts/call-${i}.jsonl`,
    });
    await fs.writeFile(path.join(transcriptsDir, `call-${i}.jsonl`), `${JSON.stringify({ at: T + i, role: 'user', text: `call ${i}` })}\n`);
  }
  await fs.writeFile(path.join(dir, 'calls.json'), JSON.stringify(seeded));

  const store = makeStore(t, dir, { now: () => T + 5000 });
  const started = await store.startCall({ callId: 'call-201' });
  assert.equal(started.startedAt, T + 5000);
  const calls = await store.listCalls();
  assert.equal(calls.length, 200);
  assert.equal(calls[0].callId, 'call-2');
  assert.equal(calls.at(-1).callId, 'call-201');
  assert.equal(await fileExists(path.join(transcriptsDir, 'call-1.jsonl')), false);
  assert.equal(await fileExists(path.join(transcriptsDir, 'call-2.jsonl')), true);
  assert.equal(await fileExists(path.join(transcriptsDir, 'call-201.jsonl')), true);
  assert.equal((await store.readTranscript('call-2')).length, 1);
  assert.deepEqual(await store.readTranscript('call-201'), []);
  assert.equal((await readRaw(dir, 'calls.json')).length, Math.min(200, MAX_CALLS));
});

// ---------------------------------------------------------------------------
// Summary cache
// ---------------------------------------------------------------------------

test('summaries: upsert/update, pending vs delivered, mark delivered and removal', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });

  const created = await store.upsertSummary({
    delegationId: 'del-1',
    taskId: 'task-1',
    targetTitle: '部署脚本',
    status: 'completed',
    result: '已上线 v1.2',
    summary: '部署脚本已完成，v1.2 已上线。',
  });
  assert.deepEqual(created, {
    delegationId: 'del-1',
    taskId: 'task-1',
    targetTitle: '部署脚本',
    status: 'completed',
    result: '已上线 v1.2',
    summary: '部署脚本已完成，v1.2 已上线。',
    createdAt: T,
  });
  assert.equal('deliveredAt' in created, false);
  assert.deepEqual(await store.getSummary('del-1'), created);
  assert.equal(await store.getSummary('unknown'), undefined);
  assert.deepEqual(await store.pendingSummaries(), [created]);
  assert.deepEqual(await readRaw(dir, 'summaries.json'), [created]);

  // Optional fields default: result -> '', targetTitle -> ''.
  clock = T + 1;
  const minimal = await store.upsertSummary({ delegationId: 'del-2', taskId: 'task-2', status: 'cancelled', summary: '已取消。' });
  assert.equal(minimal.result, '');
  assert.equal(minimal.targetTitle, '');
  assert.equal(minimal.createdAt, T + 1);
  assert.equal('deliveredAt' in minimal, false);
  assert.deepEqual((await store.listSummaries()).map((record) => record.delegationId), ['del-1', 'del-2']);

  // Delivered summaries leave pendingSummaries but stay listed.
  clock = T + 10;
  const delivered = await store.markSummaryDelivered('del-1');
  assert.equal(delivered.deliveredAt, T + 10);
  assert.deepEqual(await store.pendingSummaries(), [minimal]);
  assert.equal((await store.listSummaries()).length, 2);
  const deliveredAgain = await store.markSummaryDelivered('del-1', T + 99);
  assert.equal(deliveredAgain.deliveredAt, T + 10); // first delivery time wins
  assert.equal(await store.markSummaryDelivered('unknown'), undefined);

  // Updating an existing record keeps createdAt and deliveredAt, and keeps
  // fields that the update omits.
  clock = T + 20;
  const updated = await store.upsertSummary({
    delegationId: 'del-1',
    taskId: 'task-1',
    status: 'failed',
    summary: '复核后状态更正为失败。',
  });
  assert.equal(updated.createdAt, T);
  assert.equal(updated.deliveredAt, T + 10);
  assert.equal(updated.targetTitle, '部署脚本');
  assert.equal(updated.result, '已上线 v1.2');
  assert.equal(updated.status, 'failed');
  assert.equal(updated.summary, '复核后状态更正为失败。');
  assert.equal((await store.listSummaries()).length, 2);
  const withResult = await store.upsertSummary({ delegationId: 'del-1', taskId: 'task-1', status: 'failed', result: '新结果', summary: '更新' });
  assert.equal(withResult.result, '新结果');
  assert.equal(withResult.createdAt, T);
  assert.equal(withResult.deliveredAt, T + 10);

  // deliveredAt may be supplied directly at upsert time.
  const preDelivered = await store.upsertSummary({ delegationId: 'del-3', taskId: 'task-3', status: 'completed', summary: '送达', deliveredAt: T + 30 });
  assert.equal(preDelivered.deliveredAt, T + 30);
  assert.deepEqual((await store.pendingSummaries()).map((record) => record.delegationId), ['del-2']);

  // Persisted across instances.
  const reopened = new JsonStore({ dataDir: dir });
  assert.deepEqual(await reopened.listSummaries(), await store.listSummaries());
  await reopened.dispose();

  // Invalid inputs are rejected without writing.
  const before = await readText(dir, 'summaries.json');
  await assert.rejects(store.upsertSummary({ delegationId: '', taskId: 't', status: 'completed', summary: 's' }), TypeError);
  await assert.rejects(store.upsertSummary({ delegationId: 'x', taskId: 't', status: 'expired', summary: 's' }), TypeError);
  await assert.rejects(store.upsertSummary({ delegationId: 'x', taskId: 't', status: 'completed', summary: 5 }), TypeError);
  await assert.rejects(store.upsertSummary({ delegationId: 'x', taskId: 't', status: 'completed', summary: 's', result: 5 }), TypeError);
  await assert.rejects(store.upsertSummary({ delegationId: 'x', taskId: 't', status: 'completed', summary: 's', createdAt: NaN }), TypeError);
  await assert.rejects(store.markSummaryDelivered('del-2', NaN), TypeError);
  assert.equal(await readText(dir, 'summaries.json'), before);

  // Removal.
  assert.equal(await store.removeSummary('del-2'), true);
  assert.equal(await store.removeSummary('del-2'), false);
  assert.deepEqual((await store.listSummaries()).map((record) => record.delegationId), ['del-1', 'del-3']);
  assert.deepEqual((await readRaw(dir, 'summaries.json')).map((record) => record.delegationId), ['del-1', 'del-3']);
});

test('summaries rolling limit keeps the 200 newest by createdAt (small-limit and seeded checks)', async (t) => {
  const dirSmall = await makeTmp(t);
  const small = makeStore(t, dirSmall, { now: () => T, limits: { maxSummaries: 3 } });
  const upsert = (delegationId, createdAt, extra = {}) =>
    small.upsertSummary({ delegationId, taskId: `task-${delegationId}`, targetTitle: `标题 ${delegationId}`, status: 'completed', result: `结果 ${delegationId}`, summary: `摘要 ${delegationId}`, createdAt, ...extra });

  await upsert('s1', 100);
  await upsert('s2', 200);
  await upsert('s3', 300);
  await upsert('s4', 250);
  assert.deepEqual((await small.listSummaries()).map((record) => record.delegationId), ['s2', 's3', 's4']);

  // Updating s2 must keep createdAt=200 and must not evict anything.
  const updated = await upsert('s2', 999);
  assert.equal(updated.createdAt, 200);
  assert.deepEqual((await small.listSummaries()).map((record) => record.delegationId), ['s2', 's3', 's4']);

  // Newest-by-createdAt is kept even when inserted later with a lower timestamp:
  // s5(50) is the oldest and is immediately evicted.
  await upsert('s5', 50);
  assert.deepEqual((await small.listSummaries()).map((record) => record.delegationId), ['s2', 's3', 's4']);

  // The oldest record overall is evicted, regardless of insertion order.
  await upsert('s6', 300);
  assert.deepEqual((await small.listSummaries()).map((record) => record.delegationId), ['s3', 's4', 's6']);

  // Tie on createdAt: the earlier-inserted record is evicted first.
  const dirTie = await makeTmp(t);
  const tieStore = makeStore(t, dirTie, { now: () => T, limits: { maxSummaries: 2 } });
  const upsertTie = (delegationId) =>
    tieStore.upsertSummary({ delegationId, taskId: `task-${delegationId}`, status: 'completed', summary: `摘要 ${delegationId}`, createdAt: 500 });
  await upsertTie('tie1');
  await upsertTie('tie2');
  await upsertTie('tie3');
  assert.deepEqual((await tieStore.listSummaries()).map((record) => record.delegationId), ['tie2', 'tie3']);

  // Real default limit of 200, seeded at the boundary.
  const dir = await makeTmp(t);
  const seeded = Array.from({ length: 200 }, (_, i) => ({
    delegationId: `d${i + 1}`,
    taskId: `t${i + 1}`,
    targetTitle: `任务 ${i + 1}`,
    status: 'completed',
    result: 'ok',
    summary: `摘要 ${i + 1}`,
    createdAt: i + 1,
  }));
  await fs.writeFile(path.join(dir, 'summaries.json'), JSON.stringify(seeded));
  const store = makeStore(t, dir, { now: () => T });
  const added = await store.upsertSummary({ delegationId: 'new', taskId: 'tnew', targetTitle: '新任务', status: 'completed', result: 'ok', summary: '新摘要', createdAt: 500 });
  const all = await store.listSummaries();
  assert.equal(all.length, 200);
  assert.equal(all[0].delegationId, 'd2');
  assert.equal(all.some((record) => record.delegationId === 'd1'), false);
  assert.equal(all.at(-1).delegationId, 'new');
  assert.equal(all.at(-1).createdAt, 500);
  assert.equal((await readRaw(dir, 'summaries.json')).length, Math.min(200, MAX_SUMMARIES));
  assert.deepEqual(added, all.at(-1));
});

test('summaries rolling limit evicts delivered records before pending ones', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T, limits: { maxSummaries: 3 } });
  const ids = async () => (await store.listSummaries()).map((record) => record.delegationId);
  const add = (delegationId, createdAt, deliveredAt) =>
    store.upsertSummary({
      delegationId,
      taskId: `task-${delegationId}`,
      status: 'completed',
      summary: `摘要 ${delegationId}`,
      createdAt,
      ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    });

  await add('p1', 100);
  await add('d1', 200, 500);
  await add('d2', 300, 600);
  assert.deepEqual(await ids(), ['p1', 'd1', 'd2']);

  // p2 is the oldest by createdAt but pending: the oldest delivered record goes instead.
  await add('p2', 50);
  assert.deepEqual(await ids(), ['p1', 'd2', 'p2']);
  assert.deepEqual((await store.pendingSummaries()).map((r) => r.delegationId), ['p1', 'p2']);

  // With only one delivered record left, it is always evicted before any pending one.
  await add('p3', 400);
  assert.deepEqual(await ids(), ['p1', 'p2', 'p3']);
  assert.deepEqual((await store.pendingSummaries()).map((r) => r.delegationId), ['p1', 'p2', 'p3']);

  // When everything is pending, the oldest createdAt is evicted (ties: earlier insertion).
  await add('p4', 10);
  assert.deepEqual(await ids(), ['p1', 'p2', 'p3']);
  assert.equal((await store.pendingSummaries()).some((r) => r.delegationId === 'p4'), false);

  // Its own deliveredAt also protects a record marked delivered later.
  await store.markSummaryDelivered('p2', T + 1000);
  await add('p5', 20);
  assert.deepEqual(await ids(), ['p1', 'p3', 'p5']);
  assert.equal((await store.getSummary('p2')), undefined);
});

// ---------------------------------------------------------------------------
// Serialisation, read-your-writes, dispose
// ---------------------------------------------------------------------------

test('concurrent writes are serialised through the queue and nothing is lost or corrupted', async (t) => {
  const dir = await makeTmp(t);
  const store = makeStore(t, dir, { now: () => T });

  const taskOps = Array.from({ length: 30 }, (_, i) =>
    store.upsert(makeTask(`ct-${String(i).padStart(2, '0')}`, { createdAt: T + i, updatedAt: T + i })),
  );
  const frameOps = Array.from({ length: 12 }, (_, i) => store.append(makeFrame(`cf-${i}`, { createdAt: T })));
  const settingsOps = [
    store.saveSettings(settingsNamed('甲')),
    store.saveSettings(settingsNamed('乙')),
    store.saveSettings(settingsNamed('丙')),
  ];
  const results = await Promise.all([...taskOps, ...frameOps, ...settingsOps]);
  assert.equal(results.length, 45);

  assert.deepEqual(
    (await store.list()).map((task) => task.taskId),
    Array.from({ length: 30 }, (_, i) => `ct-${String(i).padStart(2, '0')}`),
  );
  assert.deepEqual(
    (await store.pendingAll()).map((frame) => frame.id),
    Array.from({ length: 12 }, (_, i) => `cf-${i}`),
  );
  assert.equal((await store.loadSettings()).profile.personaName, '丙');
  assert.deepEqual(await readRaw(dir, 'tasks.json'), await store.list());
  assert.equal((await readRaw(dir, 'tasks.json')).length, 30);
  assert.equal((await readRaw(dir, 'outbox.json')).length, 12);
  assert.equal((await readRaw(dir, 'settings.json')).profile.personaName, '丙');
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp')), []);

  // Interleaved appends and acks keep their call order.
  const mixedOps = Array.from({ length: 8 }, (_, i) => store.append(makeFrame(`mix-${i}`, { createdAt: T })));
  mixedOps.push(store.ackByEventId('evt-mix-0'), store.ackByEventId('evt-mix-3'), store.ackByEventId('evt-mix-6'));
  const mixedResults = await Promise.all(mixedOps);
  assert.deepEqual(mixedResults.slice(8), [1, 1, 1]);
  const remainingMix = (await store.pendingAll()).map((frame) => frame.id).filter((id) => id.startsWith('mix-'));
  assert.deepEqual(remainingMix, ['mix-1', 'mix-2', 'mix-4', 'mix-5', 'mix-7']);
  assert.equal((await readRaw(dir, 'outbox.json')).filter((frame) => frame.id.startsWith('mix-')).length, 5);

  // Read-your-writes: a read issued right after a write observes that write.
  const pendingSave = store.saveSettings(settingsNamed('丁'));
  const observed = await store.loadSettings();
  assert.equal(observed.profile.personaName, '丁');
  await pendingSave;
  const pendingUpsert = store.upsert(makeTask('read-after-write'));
  assert.equal((await store.get('read-after-write')).taskId, 'read-after-write');
  await pendingUpsert;
});

test('dispose waits for the queue to drain, is idempotent, and leaves no temporary files', async (t) => {
  const dir = await makeTmp(t);
  const store = new JsonStore({ dataDir: dir, now: () => T });

  const pending = [
    store.upsert(makeTask('d1')),
    store.startCall({ callId: 'call-dispose' }),
    store.appendTranscript('call-dispose', { role: 'user', text: '落盘' }),
    store.append(makeFrame('f-dispose', { createdAt: T })),
    store.saveSettings(settingsNamed('落盘')),
  ];
  // dispose() is called before any of those operations are awaited.
  await store.dispose();
  await store.dispose();
  await Promise.all(pending);

  assert.deepEqual((await readRaw(dir, 'tasks.json')).map((task) => task.taskId), ['d1']);
  assert.equal((await readRaw(dir, 'calls.json'))[0].callId, 'call-dispose');
  assert.equal((await readText(dir, 'transcripts/call-dispose.jsonl')).trim(), JSON.stringify({ at: T, role: 'user', text: '落盘' }));
  assert.deepEqual((await readRaw(dir, 'outbox.json')).map((frame) => frame.id), ['f-dispose']);
  assert.equal((await readRaw(dir, 'settings.json')).profile.personaName, '落盘');
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp')), []);

  // Writes issued after a dispose still work (dispose only drains).
  const more = store.upsert(makeTask('d2'));
  await store.dispose();
  assert.equal((await readRaw(dir, 'tasks.json')).length, 2);
  await more;
  assert.equal((await store.get('d2')).taskId, 'd2');

  // Disposing a fresh store with an empty queue resolves immediately.
  const empty = new JsonStore({ dataDir: path.join(dir, 'unused') });
  await empty.dispose();
  assert.equal(await fileExists(path.join(dir, 'unused')), false);
});

// ---------------------------------------------------------------------------
// Data-directory process lock
// ---------------------------------------------------------------------------

test('dataDir lock: in-process instances share one serialized queue and never lose updates', async (t) => {
  const dir = await makeTmp(t);
  const a = new JsonStore({ dataDir: dir });
  const b = new JsonStore({ dataDir: dir });
  t.after(async () => {
    await a.dispose();
    await b.dispose();
  });
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      (i % 2 === 0 ? a : b).upsert(makeTask(`p-${String(i).padStart(2, '0')}`, { createdAt: T + i, updatedAt: T + i })),
    ),
  );
  const tasks = await a.list();
  assert.equal(tasks.length, 24);
  assert.deepEqual(
    tasks.map((task) => task.taskId).sort(),
    Array.from({ length: 24 }, (_, i) => `p-${String(i).padStart(2, '0')}`).sort(),
  );
  // Different spellings of the same Windows directory also share the lock/queue.
  if (process.platform === 'win32') {
    const upper = new JsonStore({ dataDir: dir.toUpperCase() });
    t.after(async () => {
      await upper.dispose();
    });
    await upper.upsert(makeTask('upper-spelling', { createdAt: T + 100, updatedAt: T + 100 }));
    assert.equal((await a.get('upper-spelling')).taskId, 'upper-spelling');
  }
  await a.dispose();
  await b.dispose();
});

test('dataDir lock: another live process is excluded with a bounded wait and dead-pid locks are reclaimed', async (t) => {
  const dir = await makeTmp(t);
  const storeUrl = pathToFileURL(path.resolve('dist/store.js')).href;
  const childTask = JSON.stringify(makeTask('child-task'));
  const script = [
    `import { JsonStore } from ${JSON.stringify(storeUrl)};`,
    `const store = new JsonStore({ dataDir: ${JSON.stringify(dir)} });`,
    `await store.upsert(${childTask});`,
    "process.stdout.write('READY\\n');",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childErr = '';
  child.stderr.on('data', (chunk) => {
    childErr += String(chunk);
  });
  let parent = null;
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`child did not become ready: ${childErr}`)), 8000);
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (out.includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        if (!out.includes('READY')) {
          clearTimeout(timer);
          reject(new Error(`child exited early (${code}): ${childErr}`));
        }
      });
    });

    parent = new JsonStore({ dataDir: dir, lockTimeoutMs: 120 });
    const started = Date.now();
    await assert.rejects(parent.upsert(makeTask('blocked')), /locked by another process/);
    assert.ok(Date.now() - started >= 100, 'waited for the bounded lock timeout');
    // A failed lock acquisition does not poison later operations.
    await assert.rejects(parent.list(), /locked by another process/);
    await parent.dispose();
    parent = null;

    // Kill the holder without dispose: its lock file has a dead pid and is reclaimed.
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
    const recovered = new JsonStore({ dataDir: dir, lockTimeoutMs: 3000 });
    t.after(async () => {
      await recovered.dispose();
    });
    await recovered.upsert(makeTask('parent-task'));
    assert.deepEqual(
      (await recovered.list()).map((task) => task.taskId).sort(),
      ['child-task', 'parent-task'],
    );
    await recovered.dispose();
  } finally {
    if (parent !== null) await parent.dispose();
    if (child.exitCode === null) child.kill();
  }
});

test('resetSummaryDelivery clears deliveredAt atomically so a changed result can be delivered again (Bug3)', async (t) => {
  const dir = await makeTmp(t);
  let clock = T;
  const store = makeStore(t, dir, { now: () => clock });
  const base = { delegationId: 'del-r', taskId: 'task-r', targetTitle: '标题', status: 'completed', result: 'r1', summary: '摘要1', createdAt: T };
  await store.upsertSummary(base);
  clock = T + 5;
  await store.markSummaryDelivered('del-r');
  assert.equal((await store.getSummary('del-r')).deliveredAt, T + 5);
  assert.equal((await store.pendingSummaries()).length, 0);

  // Unknown delegation -> undefined, nothing written.
  const before = await readText(dir, 'summaries.json');
  assert.equal(await store.resetSummaryDelivery('does-not-exist'), undefined);
  assert.equal(await readText(dir, 'summaries.json'), before);
  assert.equal(await store.resetSummaryDelivery(''), undefined);

  const reset = await store.resetSummaryDelivery('del-r');
  assert.ok(reset);
  assert.equal('deliveredAt' in reset, false);
  assert.equal(reset.summary, '摘要1');
  assert.equal(reset.createdAt, T);
  assert.equal((await store.getSummary('del-r')).deliveredAt, undefined);
  assert.equal('deliveredAt' in (await readRaw(dir, 'summaries.json'))[0], false, 'deliveredAt is removed on disk');
  assert.deepEqual((await store.pendingSummaries()).map((record) => record.delegationId), ['del-r']);

  // Idempotent on an already-undelivered record.
  const resetAgain = await store.resetSummaryDelivery('del-r');
  assert.equal(resetAgain.deliveredAt, undefined);
  assert.equal((await store.pendingSummaries()).length, 1);

  // A subsequent upsert keeps the reopened record pending (createdAt semantics unchanged).
  clock = T + 9;
  const updated = await store.upsertSummary({ ...base, status: 'failed', result: 'r2', summary: '摘要2' });
  assert.equal(updated.createdAt, T);
  assert.equal(updated.deliveredAt, undefined);
  assert.equal(updated.result, 'r2');
  assert.equal(updated.status, 'failed');
  assert.equal((await store.pendingSummaries()).length, 1);

  // Existing semantics stay: an unchanged upsert of a delivered record still keeps deliveredAt.
  await store.markSummaryDelivered('del-r', T + 20);
  const kept = await store.upsertSummary({ ...base, summary: '摘要3' });
  assert.equal(kept.deliveredAt, T + 20);
  assert.equal(kept.summary, '摘要3');
  assert.equal((await store.pendingSummaries()).length, 0);

  // Persisted across instances.
  const reopened = new JsonStore({ dataDir: dir });
  assert.equal((await reopened.getSummary('del-r')).deliveredAt, T + 20);
  await reopened.dispose();
  await store.dispose();
});
