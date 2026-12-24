/**
 * QR pairing + token list cleanup tests (Host side).
 *
 * Covers:
 *  - src/gateway/pairing.ts: pairing host selection (Tailscale / loopback /
 *    running / stopped), payload serialization + size/QR-version helpers, the
 *    v1 payload parser shared with Android/desktop validation rules;
 *  - ControlPlane `pairing.qrcode`: owner-only, mints a fresh token whose
 *    plaintext appears only in the v1 payload, rejects oversized labels BEFORE
 *    minting, revokes an orphan token if the request is cancelled mid-flight;
 *  - ControlPlane `tokens.list`: hides revoked tokens by default and returns
 *    them only with `includeRevoked: true`.
 *
 * The manager is a small fake backed by the real JsonStore (token hashing,
 * revocation and plaintext-once semantics are the production code paths).
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import './helpers/mock-dsh.mjs';

const {
  PAIRING_LABEL_MAX_CHARS,
  PAIRING_MAX_PAYLOAD_BYTES,
  PAIRING_REDEEM_HINT,
  PAIRING_REDEEM_PATH,
  PAIRING_TOKEN_TTL_MAX_MS,
  PAIRING_TOKEN_TTL_MIN_MS,
  PAIRING_TOKEN_TTL_MS,
  PAIRING_VERSION,
  QR_BYTE_CAPACITY_M,
  defaultPairingLabel,
  formatWsHost,
  isAllowedPairingCleartextHost,
  pairingPayloadBytes,
  pairingPayloadText,
  normalizePairingTokenTtlMs,
  parsePairingPayload,
  qrVersionForByteLength,
  selectPairingHost,
} = await import('../src/gateway/pairing.ts');
const { ControlPlane } = await import('../src/rpc.ts');
const { JsonStore, PairingRedeemError } = await import('../src/store.ts');
const { clearGatewayRuntime, setGatewayRuntime } = await import('../src/gateway/runtime.ts');

const OWNER = { principal: { kind: 'owner' } };
const PHONE = { principal: { kind: 'phone' } };

const cleanup = [];

afterEach(async () => {
  clearGatewayRuntime();
  for (const fn of cleanup.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
});

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function runtime(overrides = {}) {
  return {
    running: true,
    port: 19001,
    addresses: [{ address: '127.0.0.1', port: 19001, family: 'IPv4' }],
    tailscaleEnabled: false,
    tailscaleAddress: null,
    ...overrides,
  };
}

function gatewaySettings(overrides = {}) {
  return { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [], ...overrides };
}

/** Fake manager backed by the real JsonStore; only the methods ControlPlane uses. */
async function createManager(options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mlg-pairing-'));
  const store = new JsonStore({ dataDir, ...(typeof options.now === 'function' ? { now: options.now } : {}) });
  const state = {
    gateway: gatewaySettings(options.gateway),
    createdLabels: [],
    hooks: { beforeCreateToken: null, afterCreateToken: null, getSettingsView: null },
  };
  cleanup.push(async () => {
    await store.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const manager = {
    state,
    store,
    async ensureReady() {},
    onTranscript() {
      return () => undefined;
    },
    async getSettingsView() {
      if (typeof state.hooks.getSettingsView === 'function') await state.hooks.getSettingsView();
      return {
        settings: { gateway: { ...state.gateway } },
        summarizerCloudConsent: false,
        currentTarget: null,
        callActive: false,
        defaults: {},
        profileLimits: {},
      };
    },
    async listTokens(options) {
      return { tokens: await store.listTokens(options) };
    },
    async createToken(label, options) {
      if (typeof state.hooks.beforeCreateToken === 'function') await state.hooks.beforeCreateToken(label);
      const created = await store.createToken(label, options);
      state.createdLabels.push(created.record.label);
      if (typeof state.hooks.afterCreateToken === 'function') await state.hooks.afterCreateToken(created);
      return created;
    },
    async revokeToken(id) {
      return { id, revoked: await store.revokeToken(id) };
    },
  };
  const control = new ControlPlane(manager);
  cleanup.push(() => control.dispose());
  return { manager, control, store };
}

/* -------------------------------------------------------------------------- */
/* Pure pairing helpers                                                       */
/* -------------------------------------------------------------------------- */

test('selectPairingHost prefers a bound non-loopback listener when the gateway is running', () => {
  const info = selectPairingHost(
    runtime({
      port: 19111,
      addresses: [
        { address: '127.0.0.1', port: 19111, family: 'IPv4' },
        { address: '100.101.102.103', port: 19111, family: 'IPv4' },
      ],
      tailscaleEnabled: true,
      tailscaleAddress: '100.101.102.103',
    }),
    gatewaySettings({ tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' }),
  );
  assert.deepEqual(info, {
    host: 'ws://100.101.102.103:19111',
    source: 'tailscale',
    address: '100.101.102.103',
    port: 19111,
    reachable: true,
    gatewayRunning: true,
    warning: null,
  });

  // IPv6 Tailscale listeners get bracketed in the URL.
  const v6 = selectPairingHost(
    runtime({
      port: 19112,
      addresses: [{ address: 'fd7a:115c:a1e0::1234', port: 19112, family: 'IPv6' }],
      tailscaleEnabled: true,
      tailscaleAddress: 'fd7a:115c:a1e0::1234',
    }),
    gatewaySettings(),
  );
  assert.equal(v6.host, 'ws://[fd7a:115c:a1e0::1234]:19112');
  assert.equal(v6.source, 'tailscale');
  assert.equal(v6.reachable, true);
  assert.equal(v6.warning, null);
});

test('selectPairingHost reports loopback-only when the running gateway has no Tailscale listener', () => {
  const info = selectPairingHost(runtime(), gatewaySettings({ tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' }));
  assert.equal(info.host, 'ws://127.0.0.1:19001');
  assert.equal(info.source, 'loopback');
  assert.equal(info.address, '127.0.0.1');
  assert.equal(info.port, 19001);
  assert.equal(info.reachable, false);
  assert.equal(info.gatewayRunning, true);
  assert.equal(info.warning, 'loopback-only');
});

test('selectPairingHost falls back to saved settings when the gateway is not running', () => {
  const saved = selectPairingHost(
    runtime({ running: false, port: null, addresses: [], tailscaleEnabled: false, tailscaleAddress: null }),
    gatewaySettings({ port: 18080, tailscaleEnabled: true, tailscaleAddress: '100.64.1.2' }),
  );
  assert.deepEqual(saved, {
    host: 'ws://100.64.1.2:18080',
    source: 'tailscale',
    address: '100.64.1.2',
    port: 18080,
    reachable: false,
    gatewayRunning: false,
    warning: 'gateway-not-running',
  });

  // tailscaleEnabled=false ignores a leftover address: never hand a phone an unreachable/unintended host.
  const disabled = selectPairingHost(
    runtime({ running: false, port: null, addresses: [] }),
    gatewaySettings({ port: 18080, tailscaleEnabled: false, tailscaleAddress: '100.64.1.2' }),
  );
  assert.equal(disabled.host, 'ws://127.0.0.1:18080');
  assert.equal(disabled.source, 'loopback');
  assert.equal(disabled.reachable, false);
  assert.equal(disabled.warning, 'gateway-not-running');

  // Invalid configured port falls back to the gateway default.
  const badPort = selectPairingHost(undefined, gatewaySettings({ port: 70000 }));
  assert.equal(badPort.host, 'ws://127.0.0.1:17862');
  assert.equal(badPort.port, 17862);
});

test('address formatting and cleartext rules mirror the Android HostAddress policy', () => {
  assert.equal(formatWsHost('100.64.1.2', 17862), 'ws://100.64.1.2:17862');
  assert.equal(formatWsHost('fd7a:115c:a1e0::1', 17862), 'ws://[fd7a:115c:a1e0::1]:17862');
  assert.equal(formatWsHost('ws://100.64.1.2:9999/audio', 17862), 'ws://100.64.1.2:17862');
  assert.equal(isAllowedPairingCleartextHost('100.64.0.1'), true);
  assert.equal(isAllowedPairingCleartextHost('100.127.255.254'), true);
  assert.equal(isAllowedPairingCleartextHost('100.63.255.255'), false);
  assert.equal(isAllowedPairingCleartextHost('100.128.0.1'), false);
  assert.equal(isAllowedPairingCleartextHost('127.0.0.1'), true);
  assert.equal(isAllowedPairingCleartextHost('::1'), true);
  assert.equal(isAllowedPairingCleartextHost('localhost'), true);
  assert.equal(isAllowedPairingCleartextHost('phone.tail1234.ts.net'), true);
  assert.equal(isAllowedPairingCleartextHost('fd7a:115c:a1e0::99'), true);
  assert.equal(isAllowedPairingCleartextHost('8.8.8.8'), false);
  assert.equal(isAllowedPairingCleartextHost('192.168.1.2'), false);
});

test('defaultPairingLabel uses the UTC date and payload size helpers match the v10-M capacity', () => {
  assert.equal(defaultPairingLabel(new Date('2026-12-20T23:59:59Z')), 'pairing-2026-12-20');
  assert.equal(PAIRING_VERSION, 1);
  assert.equal(PAIRING_LABEL_MAX_CHARS, 64);
  assert.equal(PAIRING_MAX_PAYLOAD_BYTES, 213);
  assert.deepEqual([...QR_BYTE_CAPACITY_M], [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
  assert.equal(qrVersionForByteLength(14), 1);
  assert.equal(qrVersionForByteLength(15), 2);
  assert.equal(qrVersionForByteLength(106), 6);
  assert.equal(qrVersionForByteLength(107), 7);
  assert.equal(qrVersionForByteLength(152), 8);
  assert.equal(qrVersionForByteLength(180), 9);
  assert.equal(qrVersionForByteLength(181), 10);
  assert.equal(qrVersionForByteLength(213), 10);
  assert.equal(qrVersionForByteLength(214), null);
  assert.equal(qrVersionForByteLength(-1), null);
  assert.equal(qrVersionForByteLength(Number.NaN), null);

  const payload = { v: 1, host: 'ws://100.64.1.2:17862', token: 'mlg_' + 'A'.repeat(43), label: 'pairing-2026-12-20' };
  const text = pairingPayloadText(payload);
  assert.equal(text, JSON.stringify(payload));
  assert.equal(pairingPayloadBytes(payload), Buffer.byteLength(text, 'utf8'));
  assert.equal(qrVersionForByteLength(pairingPayloadBytes(payload)), 8);
});

test('parsePairingPayload accepts valid v1 payloads and rejects unsafe or malformed ones', () => {
  const token = 'mlg_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
  const make = (overrides = {}) => JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862', token, label: 'pairing-2026-12-20', ...overrides });

  const ok = parsePairingPayload(make());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.payload, { v: 1, host: 'ws://100.64.1.2:17862', token, label: 'pairing-2026-12-20' });
  const noLabel = parsePairingPayload(JSON.stringify({ v: 1, host: 'ws://127.0.0.1:17862', token }));
  assert.equal(noLabel.ok, true);
  assert.equal(noLabel.payload.label, '');
  for (const host of [
    'ws://127.0.0.1:17862',
    'ws://[fd7a:115c:a1e0::1]:17862',
    'ws://phone.tail1234.ts.net:17862',
    'ws://100.64.1.2:17862/audio',
    'wss://moss.example.com/audio',
  ]) {
    assert.equal(parsePairingPayload(make({ host })).ok, true, host);
  }

  const bad = [
    null,
    42,
    '',
    'not json',
    '[]',
    make({ v: 2 }),
    make({ v: '1' }),
    JSON.stringify({ host: 'ws://100.64.1.2:17862', token }),
    make({ host: 7 }),
    make({ host: 'ws://8.8.8.8:17862' }),
    make({ host: 'ws://192.168.1.5:17862' }),
    make({ host: 'http://100.64.1.2:17862' }),
    make({ host: '100.64.1.2:17862' }),
    make({ host: 'ws://user:pass@100.64.1.2:17862' }),
    make({ host: 'ws://100.64.1.2:17862/?token=leak' }),
    make({ host: 'ws://100.64.1.2:17862#frag' }),
    make({ host: 'ws://100.64.1.2:17862/other' }),
    make({ host: 'ws://100.64.1.2:99999' }),
    make({ host: 'ws://100.64.1.2:17862 with space' }),
    make({ token: '' }),
    make({ token: 'mlg_abc def' }),
    make({ token: 7 }),
    make({ label: 7 }),
    'x'.repeat(5000),
  ];
  for (const raw of bad) {
    const result = parsePairingPayload(raw);
    assert.equal(result.ok, false, `expected rejection for ${String(raw).slice(0, 80)}`);
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.length > 0);
  }
});

/* -------------------------------------------------------------------------- */
/* RPC pairing.qrcode                                                         */
/* -------------------------------------------------------------------------- */

test('pairing.qrcode is owner-only and mints a fresh v1 payload token that verifies against the store', async () => {
  const { manager, control, store } = await createManager({
    gateway: { port: 17862, tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' },
  });
  setGatewayRuntime(runtime({
    port: 19111,
    addresses: [
      { address: '127.0.0.1', port: 19111, family: 'IPv4' },
      { address: '100.101.102.103', port: 19111, family: 'IPv4' },
    ],
    tailscaleEnabled: true,
    tailscaleAddress: '100.101.102.103',
  }));

  const forbidden = await control.handle('pairing.qrcode', {}, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'moss-concertante/forbidden');
  assert.equal((await control.handle('pairing.qrcode', {}, undefined, undefined)).ok, false);
  assert.equal((await store.listTokens()).length, 0, 'unauthorised calls must not mint a token');

  const first = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(first.ok, true, JSON.stringify(first));
  const value = first.value;
  assert.equal(value.payload.v, 1);
  assert.equal(value.payload.host, 'ws://100.101.102.103:19111');
  assert.match(value.payload.token, /^mlg_[A-Za-z0-9_-]{43}$/u);
  assert.equal(value.payload.label, defaultPairingLabel());
  assert.equal(value.payloadText, JSON.stringify(value.payload));
  assert.equal(value.label, value.payload.label);
  assert.equal(value.host, 'ws://100.101.102.103:19111');
  assert.equal(value.hostSource, 'tailscale');
  assert.equal(value.reachable, true);
  assert.equal(value.warning, null);
  assert.equal(value.record.label, value.payload.label);
  assert.equal(value.record.revokedAt, undefined);
  assert.equal(value.record.tokenHash, sha256Hex(value.payload.token));
  // H-2: every pairing token is minted with a short TTL (default 15 min) and
  // the response exposes expiresAt / ttlMs.
  assert.equal(value.ttlMs, PAIRING_TOKEN_TTL_MS);
  assert.equal(typeof value.expiresAt, 'number');
  assert.equal(value.record.expiresAt, value.expiresAt);
  assert.equal(value.expiresAt, value.record.createdAt + PAIRING_TOKEN_TTL_MS);
  assert.equal(JSON.stringify(value.record).includes(value.payload.token), false, 'record must never echo plaintext');
  assert.equal(JSON.stringify(value.payload).includes(value.record.tokenHash), false);
  assert.equal(value.qr.ecl, 'M');
  assert.equal(value.qr.byteLength, Buffer.byteLength(value.payloadText, 'utf8'));
  assert.equal(value.qr.maxBytes, PAIRING_MAX_PAYLOAD_BYTES);
  assert.equal(value.qr.version, qrVersionForByteLength(value.qr.byteLength));
  assert.ok(value.qr.version >= 1 && value.qr.version <= 10);
  assert.deepEqual(value.gateway, {
    running: true,
    port: 19111,
    addresses: [
      { address: '127.0.0.1', port: 19111, family: 'IPv4' },
      { address: '100.101.102.103', port: 19111, family: 'IPv4' },
    ],
  });
  const parsed = parsePairingPayload(value.payloadText);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.payload, value.payload);

  // The minted plaintext is a real, active gateway token; only its hash is stored.
  const record = await store.verifyToken(value.payload.token);
  assert.ok(record);
  assert.equal(record.id, value.record.id);
  assert.equal(JSON.stringify(await store.listTokens()).includes(value.payload.token), false);

  // Every call mints a new token (existing plaintext can never be recovered).
  const second = await control.handle('pairing.qrcode', { label: '  my phone  ' }, undefined, OWNER);
  assert.equal(second.ok, true);
  assert.equal(second.value.payload.label, 'my phone');
  assert.equal(second.value.record.label, 'my phone');
  assert.notEqual(second.value.payload.token, value.payload.token);
  assert.notEqual(second.value.record.id, value.record.id);
  assert.deepEqual(manager.state.createdLabels, [defaultPairingLabel(), 'my phone']);
  assert.equal((await store.listTokens()).filter((entry) => entry.revokedAt === undefined).length, 2);

  // Blank label falls back to the default; non-string / control-char labels are rejected.
  const blank = await control.handle('pairing.qrcode', { label: '   ' }, undefined, OWNER);
  assert.equal(blank.ok, true);
  assert.equal(blank.value.payload.label, defaultPairingLabel());
  for (const label of [7, { x: 1 }, 'bad\nlabel', 'x'.repeat(PAIRING_LABEL_MAX_CHARS + 1)]) {
    const bad = await control.handle('pairing.qrcode', { label }, undefined, OWNER);
    assert.equal(bad.ok, false, JSON.stringify(label));
    assert.equal(bad.error.code, 'moss-concertante/bad-request');
  }
  assert.equal((await store.listTokens()).length, 3, 'rejected labels must not mint tokens');
});

test('pairing.qrcode reports loopback-only and not-running hosts with the right warnings', async () => {
  const { control, store } = await createManager({ gateway: { port: 17862, tailscaleEnabled: false, tailscaleAddress: '' } });
  setGatewayRuntime(runtime({ port: 19002, addresses: [{ address: '127.0.0.1', port: 19002, family: 'IPv4' }] }));
  const loopback = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(loopback.ok, true);
  assert.equal(loopback.value.payload.host, 'ws://127.0.0.1:19002');
  assert.equal(loopback.value.hostSource, 'loopback');
  assert.equal(loopback.value.reachable, false);
  assert.equal(loopback.value.warning, 'loopback-only');
  assert.equal(loopback.value.gateway.running, true);

  clearGatewayRuntime();
  const stopped = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.payload.host, 'ws://127.0.0.1:17862');
  assert.equal(stopped.value.hostSource, 'loopback');
  assert.equal(stopped.value.reachable, false);
  assert.equal(stopped.value.warning, 'gateway-not-running');
  assert.deepEqual(stopped.value.gateway, { running: false, port: 17862, addresses: [] });
  assert.equal((await store.listTokens()).length, 2);
});

test('pairing.qrcode rejects an oversized label before minting any token', async () => {
  const { manager, control, store } = await createManager({ gateway: { tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' } });
  setGatewayRuntime(runtime({
    port: 17862,
    addresses: [{ address: '100.101.102.103', port: 17862, family: 'IPv4' }],
    tailscaleEnabled: true,
    tailscaleAddress: '100.101.102.103',
  }));
  // 40 astral-plane characters = 40 code points (within the 64-char label limit) but 160 UTF-8 bytes.
  const label = '😀'.repeat(40);
  assert.ok(Array.from(label).length <= PAIRING_LABEL_MAX_CHARS);
  const result = await control.handle('pairing.qrcode', { label }, undefined, OWNER);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'moss-concertante/bad-request');
  assert.match(result.error.message, /二维码|缩短/u);
  assert.equal(manager.state.createdLabels.length, 0, 'no token may be minted when the payload cannot fit a QR code');
  assert.equal((await store.listTokens()).length, 0);
});

test('pairing.qrcode cancellation before or during settings lookup mints nothing', async () => {
  const { manager, control, store } = await createManager();
  const pre = new AbortController();
  pre.abort();
  const aborted = await control.handle('pairing.qrcode', {}, pre.signal, OWNER);
  assert.equal(aborted.ok, false);
  assert.equal(aborted.error.code, 'moss-concertante/cancelled');
  assert.equal(manager.state.createdLabels.length, 0);

  const during = new AbortController();
  manager.state.hooks.getSettingsView = () => { during.abort(); };
  const mid = await control.handle('pairing.qrcode', {}, during.signal, OWNER);
  assert.equal(mid.ok, false);
  assert.equal(mid.error.code, 'moss-concertante/cancelled');
  assert.equal(manager.state.createdLabels.length, 0);
  assert.equal((await store.listTokens()).length, 0);
});

test('pairing.qrcode revokes the freshly minted token when cancelled while persisting it', async () => {
  const { manager, control, store } = await createManager();
  setGatewayRuntime(runtime());
  const controller = new AbortController();
  manager.state.hooks.afterCreateToken = () => { controller.abort(); };
  const result = await control.handle('pairing.qrcode', {}, controller.signal, OWNER);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'moss-concertante/cancelled');
  assert.equal(manager.state.createdLabels.length, 1);
  const records = await store.listTokens({ includeRevoked: true });
  assert.equal(records.length, 1);
  assert.equal(typeof records[0].revokedAt, 'number', 'orphan pairing token must be revoked');
  assert.equal((await store.listTokens()).filter((entry) => entry.revokedAt === undefined).length, 0);
});

/* -------------------------------------------------------------------------- */
/* tokens.list hides revoked tokens by default                                 */
/* -------------------------------------------------------------------------- */

test('tokens.list hides revoked tokens by default and returns them with includeRevoked: true', async () => {
  const { control, store } = await createManager();
  const a = await store.createToken('phone-a');
  const b = await store.createToken('phone-b');
  const c = await store.createToken('phone-c');
  assert.equal(await store.revokeToken(b.record.id), true);

  const active = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(active.ok, true);
  assert.deepEqual(active.value.tokens.map((token) => token.id), [a.record.id, c.record.id]);
  assert.equal(active.value.tokens.every((token) => token.revokedAt === undefined), true);
  assert.equal(JSON.stringify(active.value).includes(b.token), false, 'plaintext never appears in tokens.list');
  assert.equal(JSON.stringify(active.value).includes(b.record.id), false);
  assert.equal(JSON.stringify(active.value).includes(a.token), false);

  // No payload / null payload / explicit false all mean "active only".
  for (const payload of [undefined, null, {}, { includeRevoked: false }]) {
    const listed = await control.handle('tokens.list', payload, undefined, OWNER);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.value.tokens.map((token) => token.id), [a.record.id, c.record.id]);
  }

  // Audit mode returns all metadata records, including the revoked one.
  const audit = await control.handle('tokens.list', { includeRevoked: true }, undefined, OWNER);
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.value.tokens.map((token) => token.id), [a.record.id, b.record.id, c.record.id]);
  const revoked = audit.value.tokens.find((token) => token.id === b.record.id);
  assert.equal(typeof revoked.revokedAt, 'number');
  assert.equal(revoked.tokenHash, sha256Hex(b.token));

  // Non-boolean includeRevoked is a bad request, not a silent coercion.
  for (const includeRevoked of ['true', 1, 0, null, {}]) {
    const bad = await control.handle('tokens.list', { includeRevoked }, undefined, OWNER);
    assert.equal(bad.ok, false, JSON.stringify(includeRevoked));
    assert.equal(bad.error.code, 'moss-concertante/bad-request');
  }

  // Non-owners are still rejected.
  const forbidden = await control.handle('tokens.list', {}, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'moss-concertante/forbidden');
});

test('pairing tokens appear in tokens.list while active and disappear once revoked (audit still sees them)', async () => {
  const { control } = await createManager({ gateway: { tailscaleEnabled: true, tailscaleAddress: '100.101.102.103' } });
  setGatewayRuntime(runtime({
    port: 19111,
    addresses: [{ address: '100.101.102.103', port: 19111, family: 'IPv4' }],
    tailscaleEnabled: true,
    tailscaleAddress: '100.101.102.103',
  }));
  const paired = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(paired.ok, true);
  const id = paired.value.record.id;

  const before = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(before.ok, true);
  assert.equal(before.value.tokens.length, 1);
  assert.equal(before.value.tokens[0].id, id);
  assert.equal(before.value.tokens[0].label, defaultPairingLabel());

  const revoked = await control.handle('tokens.revoke', { id }, undefined, OWNER);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.value.revoked, true);

  const after = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(after.ok, true);
  assert.deepEqual(after.value.tokens, []);
  const audit = await control.handle('tokens.list', { includeRevoked: true }, undefined, OWNER);
  assert.equal(audit.ok, true);
  assert.equal(audit.value.tokens.length, 1);
  assert.equal(audit.value.tokens[0].id, id);
  assert.equal(typeof audit.value.tokens[0].revokedAt, 'number');

  // The revoked pairing plaintext can no longer authenticate.
  assert.equal(audit.value.tokens[0].tokenHash, sha256Hex(paired.value.payload.token));
});

/* -------------------------------------------------------------------------- */
/* H-2: short-lived pairing tokens                                           */
/* -------------------------------------------------------------------------- */

test('normalizePairingTokenTtlMs defaults to 15 min and rejects out-of-range or non-integer values', () => {
  assert.equal(PAIRING_TOKEN_TTL_MS, 15 * 60_000);
  assert.equal(PAIRING_TOKEN_TTL_MIN_MS, 60_000);
  assert.equal(PAIRING_TOKEN_TTL_MAX_MS, 24 * 60 * 60_000);
  assert.equal(normalizePairingTokenTtlMs(undefined), PAIRING_TOKEN_TTL_MS);
  assert.equal(normalizePairingTokenTtlMs(null), PAIRING_TOKEN_TTL_MS);
  assert.equal(normalizePairingTokenTtlMs(PAIRING_TOKEN_TTL_MIN_MS), PAIRING_TOKEN_TTL_MIN_MS);
  assert.equal(normalizePairingTokenTtlMs(2 * 60_000), 2 * 60_000);
  assert.equal(normalizePairingTokenTtlMs(PAIRING_TOKEN_TTL_MAX_MS), PAIRING_TOKEN_TTL_MAX_MS);
  for (const bad of [0, -1, 59_999, PAIRING_TOKEN_TTL_MAX_MS + 1, 60_000.5, Number.NaN, Number.POSITIVE_INFINITY, '60000', true, {}]) {
    assert.equal(normalizePairingTokenTtlMs(bad), null, String(bad));
  }
});

test('H-2 pairing.qrcode token is rejected by verifyToken at expiresAt and hidden from tokens.list (audit still sees it)', async () => {
  const base = Date.now();
  let clock = base;
  const { control, store } = await createManager({ now: () => clock });
  setGatewayRuntime(runtime());

  const first = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(first.ok, true, JSON.stringify(first));
  const token = first.value.payload.token;
  const id = first.value.record.id;
  assert.equal(first.value.ttlMs, PAIRING_TOKEN_TTL_MS);
  assert.equal(first.value.expiresAt, base + PAIRING_TOKEN_TTL_MS);
  assert.equal(first.value.record.expiresAt, base + PAIRING_TOKEN_TTL_MS);
  assert.ok(await store.verifyToken(token), 'valid before expiry');

  // Still valid one ms before expiry and visible in the active list.
  clock = base + PAIRING_TOKEN_TTL_MS - 1;
  assert.ok(await store.verifyToken(token));
  let listed = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.tokens.map((entry) => entry.id), [id]);
  assert.equal(typeof listed.value.tokens[0].expiresAt, 'number');

  // At expiresAt the store rejects it immediately; tokens.list hides it.
  clock = base + PAIRING_TOKEN_TTL_MS;
  assert.equal(await store.verifyToken(token), undefined, 'expired token must not verify');
  listed = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.tokens, [], 'expired tokens are hidden by default');
  // Audit mode keeps the expired record (with expiresAt) for diagnostics.
  const audit = await control.handle('tokens.list', { includeRevoked: true }, undefined, OWNER);
  assert.equal(audit.ok, true);
  assert.equal(audit.value.tokens.length, 1);
  assert.equal(audit.value.tokens[0].id, id);
  assert.equal(audit.value.tokens[0].expiresAt, base + PAIRING_TOKEN_TTL_MS);
  assert.equal(JSON.stringify(audit.value).includes(token), false, 'plaintext never appears in tokens.list');
});

test('H-2 pairing.qrcode accepts a bounded owner ttlMs override; active revoke disables the token before TTL', async () => {
  const base = Date.now();
  let clock = base;
  const { control, store, manager } = await createManager({ now: () => clock });
  setGatewayRuntime(runtime());

  const custom = await control.handle('pairing.qrcode', { ttlMs: 120_000 }, undefined, OWNER);
  assert.equal(custom.ok, true, JSON.stringify(custom));
  assert.equal(custom.value.ttlMs, 120_000);
  assert.equal(custom.value.expiresAt, base + 120_000);
  assert.equal(custom.value.record.expiresAt, base + 120_000);
  assert.ok(await store.verifyToken(custom.value.payload.token));

  // Invalid ttlMs is a bad-request and mints nothing.
  const mintedBefore = manager.state.createdLabels.length;
  for (const ttlMs of [0, -1, 59_999, PAIRING_TOKEN_TTL_MAX_MS + 1, 60_000.5, '120000', true]) {
    const bad = await control.handle('pairing.qrcode', { ttlMs }, undefined, OWNER);
    assert.equal(bad.ok, false, JSON.stringify(ttlMs));
    assert.equal(bad.error.code, 'moss-concertante/bad-request');
  }
  assert.equal(manager.state.createdLabels.length, mintedBefore, 'invalid ttlMs must not mint tokens');

  // Closing the QR modal calls tokens.revoke: the token stops verifying at once.
  const revoked = await control.handle('tokens.revoke', { id: custom.value.record.id }, undefined, OWNER);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.value.revoked, true);
  assert.equal(await store.verifyToken(custom.value.payload.token), undefined);
  const after = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.deepEqual(after.value.tokens, []);

  // Non-owners cannot mint or override the TTL.
  const forbidden = await control.handle('pairing.qrcode', { ttlMs: 60_000 }, undefined, PHONE);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'moss-concertante/forbidden');
});

/* -------------------------------------------------------------------------- */
/* Device-token redemption: pairing token (short-lived, one-time) -> device    */
/* -------------------------------------------------------------------------- */

test('pairing.qrcode mints kind=pairing and advertises the redeem hint; tokens.create defaults to kind=device', async () => {
  const { control, store } = await createManager();
  setGatewayRuntime(runtime());

  const qr = await control.handle('pairing.qrcode', {}, undefined, OWNER);
  assert.equal(qr.ok, true, JSON.stringify(qr));
  assert.equal(qr.value.record.kind, 'pairing');
  assert.equal(typeof qr.value.record.id, 'string');
  assert.ok(qr.value.record.id.length > 0);
  assert.equal(qr.value.redeemHint, PAIRING_REDEEM_HINT);
  assert.equal(PAIRING_REDEEM_HINT, '扫码后手机将自动兑换为设备令牌');
  assert.equal(PAIRING_REDEEM_PATH, '/pairing/redeem');
  assert.equal(typeof qr.value.payload.token, 'string');

  // tokens.create defaults to a long-lived device token (no expiresAt, kind device).
  const created = await control.handle('tokens.create', { label: '桌面' }, undefined, OWNER);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.value.record.kind, 'device');
  assert.equal(created.value.record.expiresAt, undefined);
  assert.equal(created.value.record.consumedAt, undefined);

  // Explicit kind: 'pairing' requires a positive ttlMs; invalid kinds are rejected BEFORE minting.
  const totalBefore = (await store.listTokens({ includeRevoked: true, includeExpired: true })).length;
  const noTtl = await control.handle('tokens.create', { label: 'x', kind: 'pairing' }, undefined, OWNER);
  assert.equal(noTtl.ok, false);
  assert.equal(noTtl.error.code, 'moss-concertante/bad-request');
  for (const kind of ['admin', 7, true]) {
    const badKind = await control.handle('tokens.create', { label: 'x', kind }, undefined, OWNER);
    assert.equal(badKind.ok, false, String(kind));
    assert.equal(badKind.error.code, 'moss-concertante/bad-request');
  }
  assert.equal((await store.listTokens({ includeRevoked: true, includeExpired: true })).length, totalBefore);
  const pairingViaCreate = await control.handle('tokens.create', { label: '短期', kind: 'pairing', ttlMs: 60_000 }, undefined, OWNER);
  assert.equal(pairingViaCreate.ok, true, JSON.stringify(pairingViaCreate));
  assert.equal(pairingViaCreate.value.record.kind, 'pairing');
  assert.equal(typeof pairingViaCreate.value.record.expiresAt, 'number');

  // tokens.list returns `kind` on every active record so the desktop can tell pending QR tokens from devices.
  const listed = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.tokens.map((token) => token.kind).sort(), ['device', 'pairing', 'pairing']);
});

test('redeemPairingToken: same label + NEW id device token replaces the pairing token (pairing consumed at once, device never expires, plaintext once)', async () => {
  const base = 1_800_000_000_000;
  let clock = base;
  const { control, store } = await createManager({ now: () => clock });
  setGatewayRuntime(runtime());

  const qr = await control.handle('pairing.qrcode', { label: '  Alice Phone  ' }, undefined, OWNER);
  assert.equal(qr.ok, true, JSON.stringify(qr));
  const pairingToken = qr.value.payload.token;
  const pairingRecord = qr.value.record;
  assert.equal(pairingRecord.kind, 'pairing');
  assert.equal(pairingRecord.label, 'Alice Phone');
  assert.equal(pairingRecord.expiresAt, base + PAIRING_TOKEN_TTL_MS);
  assert.ok(await store.verifyToken(pairingToken), 'pairing token verifies while active');

  clock = base + 5_000;
  const redeemed = await store.redeemPairingToken(pairingToken);
  assert.deepEqual(Object.keys(redeemed).sort(), ['record', 'token']);
  assert.match(redeemed.token, /^mlg_[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(redeemed.token, pairingToken);
  const device = redeemed.record;
  // New record id: revoking the old pairing id can never touch the device token.
  assert.notEqual(device.id, pairingRecord.id);
  // Same label, long-lived device kind, no expiresAt, fresh createdAt, only the hash is stored.
  assert.equal(device.label, 'Alice Phone');
  assert.equal(device.kind, 'device');
  assert.equal(device.createdAt, clock);
  assert.equal(device.expiresAt, undefined);
  assert.equal(device.revokedAt, undefined);
  assert.equal(device.consumedAt, undefined);
  assert.equal(device.tokenHash, sha256Hex(redeemed.token));
  assert.equal('token' in device, false);
  assert.equal(JSON.stringify(device).includes(redeemed.token), false);
  assert.equal(JSON.stringify(redeemed).includes(pairingToken), false);

  // The pairing token is immediately dead; the device token is active right away.
  assert.equal(await store.verifyToken(pairingToken), undefined, 'consumed pairing token must not verify');
  assert.deepEqual(await store.verifyToken(redeemed.token), device);
  // Default list = the single active device token (same label, replacing the pairing token).
  assert.deepEqual(await store.listTokens(), [device]);
  // Audit shows both: the original pairing record (same id) marked consumedAt + revokedAt.
  const audit = await store.listTokens({ includeRevoked: true });
  assert.equal(audit.length, 2);
  const consumed = audit.find((record) => record.id === pairingRecord.id);
  assert.ok(consumed);
  assert.equal(consumed.kind, 'pairing');
  assert.equal(consumed.label, 'Alice Phone');
  assert.equal(consumed.consumedAt, clock);
  assert.equal(consumed.revokedAt, clock);
  assert.equal(consumed.expiresAt, pairingRecord.expiresAt);
  assert.equal(audit.some((record) => record.id === device.id && record.kind === 'device'), true);

  // Persisted shape: one atomic tokens.json with both records, never any plaintext.
  const rawText = await readFile(path.join(store.dataDir, 'tokens.json'), 'utf8');
  const raw = JSON.parse(rawText);
  assert.equal(raw.length, 2);
  const rawPairing = raw.find((record) => record.id === pairingRecord.id);
  assert.equal(rawPairing.kind, 'pairing');
  assert.equal(rawPairing.consumedAt, clock);
  assert.equal(rawPairing.revokedAt, clock);
  assert.deepEqual(raw.find((record) => record.id === device.id), device);
  assert.equal(rawText.includes(redeemed.token), false);
  assert.equal(rawText.includes(redeemed.token.slice(4)), false);
  assert.equal(rawText.includes(pairingToken), false);

  // Web QR modal close / 60 s timer revokes the PAIRING record id after redeem:
  // idempotent (first revocation time kept) and it must NOT revoke the new device token.
  const lateRevoke = await control.handle('tokens.revoke', { id: pairingRecord.id }, undefined, OWNER);
  assert.equal(lateRevoke.ok, true);
  assert.equal(lateRevoke.value.revoked, true);
  assert.ok(await store.verifyToken(redeemed.token), 'revoking the OLD pairing id must never revoke the new device token');
  const rawAfterLateRevoke = JSON.parse(await readFile(path.join(store.dataDir, 'tokens.json'), 'utf8'));
  assert.equal(rawAfterLateRevoke.find((record) => record.id === pairingRecord.id).revokedAt, clock, 'first revocation time is kept');
  assert.equal(rawAfterLateRevoke.find((record) => record.id === device.id).revokedAt, undefined);

  // The device token has no expiry: it still verifies long after the pairing TTL would have elapsed.
  clock = base + PAIRING_TOKEN_TTL_MS + 86_400_000;
  assert.deepEqual(await store.verifyToken(redeemed.token), device);
  assert.equal(await store.verifyToken(pairingToken), undefined);
  const listed = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value.tokens.map((token) => [token.id, token.label, token.kind]), [[device.id, 'Alice Phone', 'device']]);
  assert.equal(listed.value.tokens[0].expiresAt, undefined);
  assert.equal(listed.value.tokens[0].consumedAt, undefined);
  assert.equal(JSON.stringify(listed.value).includes(redeemed.token), false);
  const auditLater = await control.handle('tokens.list', { includeRevoked: true }, undefined, OWNER);
  assert.equal(auditLater.ok, true);
  assert.equal(auditLater.value.tokens.length, 2);
  const consumedLater = auditLater.value.tokens.find((token) => token.id === pairingRecord.id);
  assert.equal(consumedLater.consumedAt, clock - 86_400_000 - (PAIRING_TOKEN_TTL_MS - 5_000));
  assert.equal(typeof consumedLater.revokedAt, 'number');
  assert.equal(auditLater.value.tokens.some((token) => token.id === device.id && token.kind === 'device'), true);

  // A fresh store instance reads the same state (device persists, pairing stays dead).
  const reopened = new JsonStore({ dataDir: store.dataDir, now: () => clock });
  cleanup.push(() => reopened.dispose());
  assert.deepEqual(await reopened.verifyToken(redeemed.token), device);
  assert.equal(await reopened.verifyToken(pairingToken), undefined);

  // Desktop revokes the DEVICE token -> verify rejects and the phone must scan a new QR.
  const revoked = await control.handle('tokens.revoke', { id: device.id }, undefined, OWNER);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.value.revoked, true);
  assert.equal(await store.verifyToken(redeemed.token), undefined);
  assert.equal(await reopened.verifyToken(redeemed.token), undefined);
  const none = await control.handle('tokens.list', {}, undefined, OWNER);
  assert.equal(none.ok, true);
  assert.deepEqual(none.value.tokens, []);
  // A fresh QR + redeem is the way back (new pairing record, new device record).
  const again = await control.handle('pairing.qrcode', { label: 'Alice Phone' }, undefined, OWNER);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.notEqual(again.value.record.id, pairingRecord.id);
  const reRedeemed = await store.redeemPairingToken(again.value.payload.token);
  assert.notEqual(reRedeemed.record.id, device.id);
  assert.equal(reRedeemed.record.label, 'Alice Phone');
  assert.ok(await store.verifyToken(reRedeemed.token));
});

test('redeemPairingToken rejects replay/expired/revoked/unknown/non-pairing tokens without minting, and supports a label override', async () => {
  const base = 1_800_100_000_000;
  let clock = base;
  const { store } = await createManager({ now: () => clock });
  setGatewayRuntime(runtime());
  const expectCode = (promise, code) => assert.rejects(promise, (error) => {
    assert.equal(error instanceof PairingRedeemError, true);
    assert.equal(error.name, 'PairingRedeemError');
    assert.equal(error.code, code);
    return true;
  });
  const auditAll = () => store.listTokens({ includeRevoked: true, includeExpired: true });

  // Unknown / empty / non-string values.
  await expectCode(store.redeemPairingToken('mlg_not_a_real_pairing_token'), 'invalid-token');
  await expectCode(store.redeemPairingToken(''), 'invalid-token');
  await expectCode(store.redeemPairingToken(undefined), 'invalid-token');
  assert.equal((await auditAll()).length, 0);

  // Ordinary device tokens (long-lived or TTL) are not redeemable and stay untouched.
  const deviceDirect = await store.createToken('电脑');
  assert.equal(deviceDirect.record.kind, 'device');
  await expectCode(store.redeemPairingToken(deviceDirect.token), 'not-pairing-token');
  assert.deepEqual(await store.verifyToken(deviceDirect.token), deviceDirect.record);
  const shortDevice = await store.createToken('临时电脑', { ttlMs: 60_000 });
  assert.equal(shortDevice.record.kind, 'device');
  await expectCode(store.redeemPairingToken(shortDevice.token), 'not-pairing-token');
  assert.ok(await store.verifyToken(shortDevice.token));

  // Expired pairing token -> 'expired'; it stays un-consumed and no device is minted.
  const expired = await store.createToken('过期', { kind: 'pairing', ttlMs: 60_000 });
  assert.equal(expired.record.kind, 'pairing');
  assert.equal(expired.record.expiresAt, clock + 60_000);
  clock += 60_000;
  await expectCode(store.redeemPairingToken(expired.token), 'expired');
  assert.equal(await store.verifyToken(expired.token), undefined);
  let audit = await auditAll();
  assert.equal(audit.length, 3, 'no device record was minted by the failed redemption');
  const expiredRecord = audit.find((record) => record.id === expired.record.id);
  assert.equal(expiredRecord.consumedAt, undefined);
  assert.equal(expiredRecord.revokedAt, undefined);

  // Revoked pairing token -> 'revoked'; no device is minted and nothing is consumed.
  const revoked = await store.createToken('已吊销', { kind: 'pairing', ttlMs: 60_000 });
  assert.equal(await store.revokeToken(revoked.record.id), true);
  await expectCode(store.redeemPairingToken(revoked.token), 'revoked');
  audit = await auditAll();
  assert.equal(audit.length, 4);
  const revokedRecord = audit.find((record) => record.id === revoked.record.id);
  assert.equal(revokedRecord.consumedAt, undefined);
  assert.equal(typeof revokedRecord.revokedAt, 'number');

  // Real redemption with a label override: override applies to the new device token only.
  const good = await store.createToken('  Bob Phone  ', { kind: 'pairing', ttlMs: PAIRING_TOKEN_TTL_MS });
  assert.equal(good.record.label, 'Bob Phone');
  const first = await store.redeemPairingToken(good.token, { label: '  Bob 的新手机  ' });
  assert.equal(first.record.label, 'Bob 的新手机');
  assert.equal(first.record.kind, 'device');
  assert.notEqual(first.record.id, good.record.id);
  assert.equal(first.record.expiresAt, undefined);
  assert.equal(first.record.createdAt, clock);
  audit = await auditAll();
  const goodPairingRecord = audit.find((record) => record.id === good.record.id);
  assert.equal(goodPairingRecord.label, 'Bob Phone', 'the pairing record keeps its original label');
  assert.equal(goodPairingRecord.consumedAt, clock);
  assert.equal(goodPairingRecord.revokedAt, clock);
  const countAfterFirst = audit.length;
  assert.equal(countAfterFirst, 6);
  assert.equal(audit.filter((record) => record.kind === 'device' && record.revokedAt === undefined).length, 3);

  // Duplicate redemption -> 'already-consumed'; no extra record, device token still active.
  await expectCode(store.redeemPairingToken(good.token), 'already-consumed');
  await expectCode(store.redeemPairingToken(good.token, { label: '攻击者' }), 'already-consumed');
  audit = await auditAll();
  assert.equal(audit.length, countAfterFirst, 'replay must not mint another device token');
  assert.equal(audit.filter((record) => record.label === '攻击者').length, 0);
  assert.ok(await store.verifyToken(first.token), 'failed replays never invalidate the issued device token');

  // Invalid label override throws TypeError BEFORE consuming the pairing token.
  const good2 = await store.createToken('Carol', { kind: 'pairing', ttlMs: 60_000 });
  await assert.rejects(store.redeemPairingToken(good2.token, { label: 7 }), TypeError);
  assert.ok(await store.verifyToken(good2.token), 'a TypeError on label must not consume the pairing token');
  assert.equal((await store.verifyToken(good2.token)).consumedAt, undefined);

  // createToken validation and option forms.
  await assert.rejects(store.createToken('x', { kind: 'pairing' }), TypeError, 'pairing requires ttlMs');
  await assert.rejects(store.createToken('x', { kind: 'admin', ttlMs: 1_000 }), TypeError);
  await assert.rejects(store.createToken('x', { kind: 'pairing', ttlMs: 60_000, label: 5 }), TypeError);
  await assert.rejects(store.createToken(7, { kind: 'pairing', ttlMs: 60_000 }), TypeError);
  const beforeInvalid = (await auditAll()).length;
  await assert.rejects(store.createToken('x', { kind: 'pairing', ttlMs: 0 }), TypeError);
  assert.equal((await auditAll()).length, beforeInvalid, 'rejected createToken calls persist nothing');
  const withOptionsLabel = await store.createToken('ignored', { kind: 'pairing', ttlMs: 60_000, label: '  选项标签  ' });
  assert.equal(withOptionsLabel.record.label, '选项标签');
  assert.equal(withOptionsLabel.record.kind, 'pairing');
  assert.equal(withOptionsLabel.record.expiresAt, clock + 60_000);
});

test('legacy records without kind normalize to long-lived device tokens; device tokens ignore consumedAt; pairing consumedAt is rejected', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mlg-pairing-legacy-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const clock = 1_800_200_000_000;
  const legacyPlain = 'mlg_legacy_plaintext_0123456789abcdefghijklmnop';
  const legacyTtlPlain = 'mlg_legacy_ttl_plaintext_0123456789abcdefghijkl';
  const consumedDevicePlain = 'mlg_device_with_consumed_at_0123456789abcdef';
  const consumedPairingPlain = 'mlg_pairing_consumed_only_0123456789abcdefghijk';
  await writeFile(path.join(dir, 'tokens.json'), JSON.stringify([
    { id: 'legacy-1', tokenHash: sha256Hex(legacyPlain), label: '旧设备', createdAt: 1000 },
    { id: 'legacy-ttl', tokenHash: sha256Hex(legacyTtlPlain), label: '上轮配对', createdAt: 1000, expiresAt: clock + 60_000 },
    { id: 'device-consumed-field', tokenHash: sha256Hex(consumedDevicePlain), label: '带 consumedAt 的设备', createdAt: 1000, kind: 'device', consumedAt: 555 },
    { id: 'pairing-consumed-only', tokenHash: sha256Hex(consumedPairingPlain), label: '只标消费的配对', createdAt: 1000, kind: 'pairing', expiresAt: clock + 60_000, consumedAt: 999 },
  ], null, 2));
  const store = new JsonStore({ dataDir: dir, now: () => clock });
  cleanup.push(() => store.dispose());

  // Default list hides the consumed pairing record even though it has no revokedAt.
  const listed = await store.listTokens();
  assert.deepEqual(listed.map((record) => [record.id, record.kind]), [
    ['legacy-1', 'device'],
    ['legacy-ttl', 'device'],
    ['device-consumed-field', 'device'],
  ]);
  const audit = await store.listTokens({ includeRevoked: true });
  assert.equal(audit.length, 4);
  assert.equal(audit.find((record) => record.id === 'pairing-consumed-only').consumedAt, 999);

  // Legacy records are ordinary device tokens; redeem refuses them.
  const legacyRecord = await store.verifyToken(legacyPlain);
  assert.equal(legacyRecord.kind, 'device');
  assert.equal(legacyRecord.expiresAt, undefined);
  await assert.rejects(store.redeemPairingToken(legacyPlain), (error) => error.code === 'not-pairing-token');

  // A legacy TTL record still expires but is NOT a redeemable pairing token.
  const ttlRecord = await store.verifyToken(legacyTtlPlain);
  assert.equal(ttlRecord.kind, 'device');
  assert.equal(ttlRecord.expiresAt, clock + 60_000);
  await assert.rejects(store.redeemPairingToken(legacyTtlPlain), (error) => error.code === 'not-pairing-token');

  // consumedAt never affects a device token (verifyToken still accepts it).
  const deviceRecord = await store.verifyToken(consumedDevicePlain);
  assert.equal(deviceRecord.kind, 'device');
  assert.equal(deviceRecord.consumedAt, 555);
  await assert.rejects(store.redeemPairingToken(consumedDevicePlain), (error) => error.code === 'not-pairing-token');

  // A pairing record with consumedAt is rejected by verifyToken and redeem even without revokedAt.
  assert.equal(await store.verifyToken(consumedPairingPlain), undefined);
  await assert.rejects(store.redeemPairingToken(consumedPairingPlain), (error) => error.code === 'already-consumed');

  // New tokens persist kind explicitly; the next write also normalizes legacy entries to kind:'device'.
  const created = await store.createToken('新设备');
  assert.equal(created.record.kind, 'device');
  assert.equal(created.record.expiresAt, undefined);
  const rawAfter = JSON.parse(await readFile(path.join(dir, 'tokens.json'), 'utf8'));
  assert.equal(rawAfter.find((record) => record.id === created.record.id).kind, 'device');
  assert.equal(rawAfter.find((record) => record.id === 'legacy-1').kind, 'device');
  assert.equal(rawAfter.find((record) => record.id === 'legacy-1').expiresAt, undefined);
});

test('redeemPairingToken is atomic under concurrent redemption: exactly one device token is minted, replays get already-consumed', async () => {
  const { store } = await createManager();
  setGatewayRuntime(runtime());
  const pairing = await store.createToken('并发手机', { kind: 'pairing', ttlMs: PAIRING_TOKEN_TTL_MS });
  // A second store instance for the same dataDir shares the per-directory queue/lock.
  const second = new JsonStore({ dataDir: store.dataDir });
  cleanup.push(() => second.dispose());
  const results = await Promise.allSettled([
    store.redeemPairingToken(pairing.token),
    second.redeemPairingToken(pairing.token),
    store.redeemPairingToken(pairing.token),
    second.redeemPairingToken(pairing.token),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one redemption may succeed');
  assert.equal(rejected.length, 3);
  for (const result of rejected) {
    assert.equal(result.reason instanceof PairingRedeemError, true);
    assert.equal(result.reason.code, 'already-consumed');
  }
  const winner = fulfilled[0].value;
  assert.equal(winner.record.kind, 'device');
  assert.equal(winner.record.label, '并发手机');
  assert.notEqual(winner.record.id, pairing.record.id);
  // Only one device token exists and verifies; the pairing token is dead; one atomic file holds both records.
  const all = await store.listTokens({ includeRevoked: true, includeExpired: true });
  assert.equal(all.length, 2);
  assert.equal(all.filter((record) => record.kind === 'device').length, 1);
  assert.equal(all.filter((record) => record.kind === 'pairing' && record.consumedAt !== undefined).length, 1);
  assert.deepEqual(await store.verifyToken(winner.token), winner.record);
  assert.deepEqual(await second.verifyToken(winner.token), winner.record);
  assert.equal(await store.verifyToken(pairing.token), undefined);
  const raw = JSON.parse(await readFile(path.join(store.dataDir, 'tokens.json'), 'utf8'));
  assert.equal(raw.length, 2);
  assert.equal(raw.filter((record) => record.kind === 'device').length, 1);
  // No temp files left behind by the concurrent atomic writes.
  const leftovers = (await readdir(store.dataDir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});
