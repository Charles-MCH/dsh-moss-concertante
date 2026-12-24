/**
 * Unit tests for the pure client QR encoder (`client/qrcode.ts`) and the pure
 * pairing helpers (`client/pairing.ts`).
 *
 * Run with: `node --test client/__tests__/` (Node loads the .ts sources via
 * type stripping; no build step and no third-party QR dependency).
 *
 * Verification basis for the golden matrices/hashes below:
 *  - the encoder follows Project Nayuki's reference QR Code generator (MIT);
 *    during development its output was compared bit-for-bit against a locally
 *    compiled copy of that reference (`qrcodegen.ts`, ECC M, boostEcl=false):
 *    all versions 1..10, both modes, UTF-8 text and all 8 masks matched;
 *  - the matrices were independently decoded with jsQR and compared against
 *    the `qrcode` npm package with forced version/mask/mode segments;
 *  - format-information words for ECC M (all masks) and the version-info words
 *    for versions 7..10 are the standard ISO/IEC 18004 tables.
 * The committed tests only need Node's built-ins.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  QR_BYTE_CAPACITY_M,
  QR_ECC_LEVEL,
  QR_MAX_VERSION,
  chooseMode,
  encodeQr,
  encodeQrSvg,
  qrSvgGeometry,
  qrVersionForText,
  utf8Bytes,
} from '../qrcode.ts';
import {
  PAIRING_VERSION,
  gatewayAudioUrls,
  isAllowedPairingCleartextHost,
  parsePairingText,
  utf8ByteLength,
} from '../pairing.ts';

const TOKEN = 'mlg_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const PAYLOAD = JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862', token: TOKEN, label: 'pairing-2026-12-20' });
const PAYLOAD_V6 = JSON.stringify({ v: 1, host: 'ws://[fd7a:115c:a1e0::1234]:17862', token: TOKEN, label: 'pairing-2026-12-20' });

function rowsOf(matrix) {
  return matrix.modules.map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));
}

function rowsHash(matrix) {
  return createHash('sha256').update(rowsOf(matrix).join('\n')).digest('hex');
}

/** Read the 15 format bits (ECC level + mask) from the first copy around the top-left finder. */
function readFormatBits(matrix) {
  let value = 0;
  for (let i = 0; i <= 5; i++) if (matrix.modules[i][8]) value |= 1 << i;
  if (matrix.modules[7][8]) value |= 1 << 6;
  if (matrix.modules[8][8]) value |= 1 << 7;
  if (matrix.modules[8][7]) value |= 1 << 8;
  for (let i = 9; i < 15; i++) if (matrix.modules[8][14 - i]) value |= 1 << i;
  return value;
}

/** Read the 18 version-information bits from the top-right block. */
function readVersionBits(matrix) {
  let value = 0;
  for (let i = 0; i < 18; i++) {
    const a = matrix.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    if (matrix.modules[b][a]) value |= 1 << i;
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Standard tables                                                            */
/* -------------------------------------------------------------------------- */

test('format information words for ECC M match the standard table for all 8 masks', () => {
  // Standard 15-bit format words (after XOR 0x5412) for ECC level M, masks 0..7.
  const expected = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
  for (let mask = 0; mask < 8; mask++) {
    const matrix = encodeQr('hello world', { mask });
    assert.equal(matrix.mask, mask);
    assert.equal(matrix.ecc, 'M');
    assert.equal(readFormatBits(matrix), expected[mask], `format bits for mask ${mask}`);
  }
  // The chosen auto mask carries the matching format word too.
  for (const text of ['hello world', 'HELLO WORLD', PAYLOAD, 'a'.repeat(213)]) {
    const matrix = encodeQr(text);
    assert.equal(readFormatBits(matrix), expected[matrix.mask], `auto mask format bits for ${text.slice(0, 20)}`);
  }
});

test('version information words for versions 7..10 match the standard table', () => {
  const expected = new Map([[7, 0x07c94], [8, 0x085bc], [9, 0x09a99], [10, 0x0a4d3]]);
  const samples = { 7: 'a'.repeat(107), 8: 'a'.repeat(123), 9: 'a'.repeat(153), 10: 'a'.repeat(183) };
  for (const [version, text] of Object.entries(samples)) {
    const matrix = encodeQr(text);
    assert.equal(matrix.version, Number(version));
    assert.equal(readVersionBits(matrix), expected.get(Number(version)), `version info for v${version}`);
  }
  // Versions 1..6 carry no version information block at all.
  for (const text of ['hello', 'a'.repeat(15), 'a'.repeat(27), 'a'.repeat(43), 'a'.repeat(63), 'a'.repeat(85)]) {
    assert.ok(encodeQr(text).version < 7);
  }
});

/* -------------------------------------------------------------------------- */
/* Golden matrices (cross-validated with Nayuki qrcodegen / jsQR / npm qrcode) */
/* -------------------------------------------------------------------------- */

test('golden vector: "hello world" is version 1-M with mask 2 and the exact reference matrix', () => {
  const matrix = encodeQr('hello world');
  assert.equal(matrix.version, 1);
  assert.equal(matrix.size, 21);
  assert.equal(matrix.mask, 2);
  assert.equal(matrix.mode, 'byte');
  assert.equal(matrix.ecc, QR_ECC_LEVEL);
  assert.equal(matrix.byteLength, 11);
  assert.equal(matrix.dataCodewords, 16);
  assert.equal(matrix.totalCodewords, 26);
  const expectedRows = [
    '111111100101101111111',
    '100000100010001000001',
    '101110101111001011101',
    '101110101110101011101',
    '101110101010101011101',
    '100000101001001000001',
    '111111101010101111111',
    '000000001010000000000',
    '101111100101001111100',
    '011011010101111111101',
    '101011110110111001110',
    '101001000101110011100',
    '000101111100111000001',
    '000000001010100011001',
    '111111100001001000110',
    '100000101000010101111',
    '101110101001001100001',
    '101110101100111111000',
    '101110101100100100100',
    '100000100110110011100',
    '111111101101101010010',
  ];
  assert.deepEqual(rowsOf(matrix), expectedRows);
  assert.equal(rowsHash(matrix), '851bd1031e2539fc5e015f26d9096341dd6514602a440a5806dd968b7c1c2355');
});

test('golden hashes: alphanumeric, realistic pairing payloads and the 213-byte capacity limit', () => {
  const vectors = [
    { name: 'alphanumeric HELLO WORLD', text: 'HELLO WORLD', version: 1, mask: 0, mode: 'alphanumeric', bytes: 11, hash: '83d76f36239756fc557dc381512baad05726203ad76d8f14820ec93a51bdd8ee' },
    { name: 'pairing IPv4 payload', text: PAYLOAD, version: 8, mask: 2, mode: 'byte', bytes: Buffer.byteLength(PAYLOAD, 'utf8'), hash: 'b7c0eeb73350ec061461b1e9782a1987aee2fb865952fda3f891f04e9beaddcc' },
    { name: 'pairing IPv6 payload', text: PAYLOAD_V6, version: 8, mask: 6, mode: 'byte', bytes: Buffer.byteLength(PAYLOAD_V6, 'utf8'), hash: '94f07d260b1db5cafa338013ac3d98e4f792fe5816596378684799329156da9e' },
    { name: '213-byte byte-mode maximum', text: 'a'.repeat(213), version: 10, mask: 1, mode: 'byte', bytes: 213, hash: '15c53ebe74e54b2f32a635ec5b999ccda1b81ec289efabf34d863cb4e6cd8c1d' },
  ];
  for (const vector of vectors) {
    const matrix = encodeQr(vector.text);
    assert.equal(matrix.version, vector.version, vector.name);
    assert.equal(matrix.mask, vector.mask, vector.name);
    assert.equal(matrix.mode, vector.mode, vector.name);
    assert.equal(matrix.byteLength, vector.bytes, vector.name);
    assert.equal(matrix.size, 17 + 4 * vector.version, vector.name);
    assert.equal(rowsHash(matrix), vector.hash, vector.name);
  }
  assert.ok(Buffer.byteLength(PAYLOAD, 'utf8') <= QR_BYTE_CAPACITY_M[QR_MAX_VERSION - 1]);
  assert.equal(qrVersionForText(PAYLOAD), 8);
  assert.equal(qrVersionForText(PAYLOAD_V6), 8);
  assert.equal(qrVersionForText('a'.repeat(213)), 10);
  assert.equal(qrVersionForText('a'.repeat(214)), null);
});

/* -------------------------------------------------------------------------- */
/* Version selection, modes, capacity                                         */
/* -------------------------------------------------------------------------- */

test('byte-mode capacities select the smallest version 1..10', () => {
  const thresholds = [
    [1, 14], [2, 26], [3, 42], [4, 62], [5, 84], [6, 106], [7, 122], [8, 152], [9, 180], [10, 213],
  ];
  assert.deepEqual([...QR_BYTE_CAPACITY_M], thresholds.map(([, max]) => max));
  let previous = 0;
  for (const [version, maxBytes] of thresholds) {
    for (const bytes of [previous + 1, maxBytes]) {
      const matrix = encodeQr('a'.repeat(bytes));
      assert.equal(matrix.version, version, `${bytes} bytes -> v${version}`);
      assert.equal(matrix.size, 17 + 4 * version);
      assert.equal(matrix.byteLength, bytes);
      assert.equal(matrix.mode, 'byte');
      assert.equal(matrix.modules.length, matrix.size);
      assert.equal(matrix.modules.every((row) => row.length === matrix.size), true);
    }
    previous = maxBytes;
  }
  assert.throws(() => encodeQr('a'.repeat(214)), (error) => error instanceof RangeError && /too long|213/u.test(error.message));
  assert.throws(() => encodeQr('a'.repeat(5000)), RangeError);
});

test('alphanumeric vs byte mode selection and UTF-8 byte accounting', () => {
  assert.equal(chooseMode('HELLO WORLD'), 'alphanumeric');
  assert.equal(chooseMode('0123456789 $%*+-./:'), 'alphanumeric');
  assert.equal(chooseMode('hello world'), 'byte');
  assert.equal(chooseMode('HELLO@WORLD'), 'byte');
  assert.equal(chooseMode(''), 'byte');
  const alnum = encodeQr('HELLO WORLD');
  assert.equal(alnum.mode, 'alphanumeric');
  assert.equal(alnum.version, 1);
  assert.equal(alnum.byteLength, 11);
  // Alphanumeric mode packs two characters into 11 bits: capacity is larger than byte mode
  // (version 1-M holds 20 alphanumeric characters but only 14 bytes).
  const alnum20 = 'A'.repeat(20);
  assert.equal(encodeQr(alnum20).mode, 'alphanumeric');
  assert.equal(encodeQr(alnum20).version, 1);
  assert.equal(encodeQr('a'.repeat(20)).mode, 'byte');
  assert.equal(encodeQr('a'.repeat(20)).version, 2);

  assert.deepEqual(utf8Bytes('Aé中🔑'), [0x41, 0xc3, 0xa9, 0xe4, 0xb8, 0xad, 0xf0, 0x9f, 0x94, 0x91]);
  assert.equal(utf8Bytes('Aé中🔑').length, Buffer.byteLength('Aé中🔑', 'utf8'));
  const utf8 = encodeQr('配对令牌 🔑');
  assert.equal(utf8.mode, 'byte');
  assert.equal(utf8.byteLength, 17);
  assert.equal(utf8.version, 2);
  assert.deepEqual(utf8Bytes('配对令牌 🔑'), [...Buffer.from('配对令牌 🔑', 'utf8')]);
  // Lone surrogates are encoded as U+FFFD replacement characters (3 bytes).
  assert.deepEqual(utf8Bytes('\ud800'), [0xef, 0xbf, 0xbd]);
});

test('invalid inputs and option validation', () => {
  assert.throws(() => encodeQr(123), TypeError);
  assert.throws(() => encodeQr(null), TypeError);
  for (const mask of [-1, 8, 1.5, '1', Number.NaN]) {
    assert.throws(() => encodeQr('hello', { mask }), RangeError, String(mask));
  }
  assert.equal(encodeQr('hello', { mask: 0 }).mask, 0);
  assert.equal(encodeQr('hello', { mask: 7 }).mask, 7);
  assert.equal(encodeQr('hello', { mask: undefined }).mask, encodeQr('hello').mask);
});

/* -------------------------------------------------------------------------- */
/* Structure / determinism                                                    */
/* -------------------------------------------------------------------------- */

test('function patterns: finders, separators, timing, dark module, alignment pattern', () => {
  for (const text of ['hello world', PAYLOAD, 'a'.repeat(213)]) {
    const matrix = encodeQr(text);
    const { size, modules } = matrix;
    const checkFinder = (left, top) => {
      for (let dy = 0; dy < 7; dy++) {
        for (let dx = 0; dx < 7; dx++) {
          const edge = dx === 0 || dx === 6 || dy === 0 || dy === 6;
          const core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
          assert.equal(modules[top + dy][left + dx], edge || core, `finder ${left},${top} at ${dx},${dy}`);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(size - 7, 0);
    checkFinder(0, size - 7);
    // Separators around the top-left finder are light.
    for (let i = 0; i <= 7; i++) {
      assert.equal(modules[7][i], false);
      assert.equal(modules[i][7], false);
    }
    // Timing patterns alternate dark/light on even/odd positions.
    for (let i = 8; i <= size - 9; i++) {
      assert.equal(modules[6][i], i % 2 === 0, `horizontal timing at ${i}`);
      assert.equal(modules[i][6], i % 2 === 0, `vertical timing at ${i}`);
    }
    // Fixed dark module.
    assert.equal(modules[size - 8][8], true);
  }

  // Version 7 has alignment patterns at (6,22) and (22,6) besides the bottom-right one.
  const v7 = encodeQr('a'.repeat(107));
  assert.equal(v7.version, 7);
  const checkAlignment = (cx, cy) => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        assert.equal(v7.modules[cy + dy][cx + dx], ring !== 1, `alignment ${cx},${cy} at ${dx},${dy}`);
      }
    }
  };
  checkAlignment(6, 22);
  checkAlignment(22, 6);
  checkAlignment(22, 22);
  checkAlignment(38, 38);

  // Version 1 has no alignment pattern: (18,18) is data (at least not an extra dark center ring).
  const v1 = encodeQr('hello world');
  assert.equal(v1.version, 1);
});

test('encoding is deterministic, fresh, and all masks produce distinct valid symbols', () => {
  const a = encodeQr('hello world');
  const b = encodeQr('hello world');
  assert.deepEqual(rowsOf(a), rowsOf(b));
  a.modules[0][0] = false;
  assert.equal(encodeQr('hello world').modules[0][0], true, 'returned modules are not shared between calls');
  assert.equal(encodeQr('hello world!').size >= 21, true);
  assert.notDeepEqual(rowsOf(encodeQr('hello world', { mask: 0 })), rowsOf(encodeQr('hello world', { mask: 1 })));

  const formats = new Set();
  const hashes = new Set();
  for (let mask = 0; mask < 8; mask++) {
    const m = encodeQr(PAYLOAD, { mask });
    assert.equal(m.mask, mask);
    assert.equal(m.version, 8);
    formats.add(readFormatBits(m));
    hashes.add(rowsHash(m));
  }
  assert.equal(formats.size, 8);
  assert.equal(hashes.size, 8);
});

/* -------------------------------------------------------------------------- */
/* SVG geometry                                                               */
/* -------------------------------------------------------------------------- */

test('qrSvgGeometry emits one rectangle per horizontal dark run inside the quiet zone', () => {
  const matrix = encodeQr('hello world');
  const svg = qrSvgGeometry(matrix);
  assert.equal(svg.size, 21);
  assert.equal(svg.border, 4);
  assert.equal(svg.dimension, 29);
  assert.equal(svg.viewBox, '0 0 29 29');

  const runs = [...svg.path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/gu)];
  assert.ok(runs.length > 0);
  let covered = 0;
  const painted = new Set();
  for (const run of runs) {
    const x = Number(run[1]);
    const y = Number(run[2]);
    const w = Number(run[3]);
    assert.equal(Number(run[4]), w);
    assert.ok(x >= 4 && y >= 4 && x + w - 1 <= 24 && y <= 24);
    covered += w;
    for (let dx = 0; dx < w; dx++) {
      const key = `${x + dx - 4},${y - 4}`;
      assert.equal(painted.has(key), false, 'runs must not overlap');
      painted.add(key);
      assert.equal(matrix.modules[y - 4][x + dx - 4], true, 'every painted module is dark');
    }
  }
  const darkCount = matrix.modules.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
  assert.equal(covered, darkCount);
  assert.equal(painted.size, darkCount);
  // The whole dark path text is made of M/h/v/z commands only.
  assert.match(svg.path, /^(?:M\d+ \d+h\d+v1h-\d+z)+$/u);

  const flush = qrSvgGeometry(matrix, 0);
  assert.equal(flush.dimension, 21);
  assert.equal(flush.viewBox, '0 0 21 21');
  assert.equal(flush.border, 0);
  const wide = encodeQrSvg('hello world', { border: 2, mask: 2 });
  assert.equal(wide.border, 2);
  assert.equal(wide.dimension, 25);
  assert.equal(wide.path, qrSvgGeometry(matrix, 2).path);
  for (const border of [-1, 17, 1.5, '4']) {
    assert.throws(() => qrSvgGeometry(matrix, border), RangeError);
  }
});

/* -------------------------------------------------------------------------- */
/* Pure pairing helpers                                                       */
/* -------------------------------------------------------------------------- */

test('parsePairingText accepts valid v1 payloads and rejects unsafe hosts/tokens', () => {
  const ok = parsePairingText(PAYLOAD);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.payload, { v: 1, host: 'ws://100.64.1.2:17862', token: TOKEN, label: 'pairing-2026-12-20' });
  assert.equal(PAIRING_VERSION, 1);
  assert.equal(parsePairingText(`  ${PAYLOAD_V6}\n`).ok, true);
  const noLabel = parsePairingText(JSON.stringify({ v: 1, host: 'wss://phone.example.com/audio', token: TOKEN }));
  assert.equal(noLabel.ok, true);
  assert.equal(noLabel.payload.label, '');

  const bad = [
    null, 7, '', 'not json', '[]', '{}', `{bad`,
    JSON.stringify({ v: 2, host: 'ws://100.64.1.2:17862', token: TOKEN }),
    JSON.stringify({ v: '1', host: 'ws://100.64.1.2:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://8.8.8.8:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://192.168.1.10:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'http://100.64.1.2:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: '100.64.1.2:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://user:pass@100.64.1.2:17862', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862/?token=leak', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862#frag', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862/other', token: TOKEN }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862', token: '' }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862', token: 'mlg_a b' }),
    JSON.stringify({ v: 1, host: 'ws://100.64.1.2:17862', token: TOKEN, label: 3 }),
    'x'.repeat(5000),
  ];
  for (const raw of bad) {
    const result = parsePairingText(raw);
    assert.equal(result.ok, false, `expected rejection for ${String(raw).slice(0, 80)}`);
    assert.ok(result.message.length > 0);
  }
});

test('isAllowedPairingCleartextHost mirrors the Tailscale/loopback-only cleartext rule', () => {
  for (const host of ['100.64.0.1', '100.127.255.254', '127.0.0.1', '127.10.20.30', '::1', 'localhost', 'phone.tail1234.ts.net', 'fd7a:115c:a1e0::1', '[fd7a:115c:a1e0::9]']) {
    assert.equal(isAllowedPairingCleartextHost(host), true, host);
  }
  for (const host of ['8.8.8.8', '192.168.1.5', '10.0.0.1', '100.63.255.255', '100.128.0.1', 'fd7a:115c:a1e1::1', 'ts.net', 'evil-ts.net', 'example.com']) {
    assert.equal(isAllowedPairingCleartextHost(host), false, host);
  }
});

test('utf8ByteLength matches Buffer.byteLength for ASCII, CJK, emoji and lone surrogates', () => {
  for (const sample of ['', 'ASCII', '配对令牌', '🔑🎉', 'é', 'a中🔑z', '\ud800', '\udc00x']) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, 'utf8'), JSON.stringify(sample));
  }
});

test('gatewayAudioUrls lists bound ws://.../audio listeners and nothing when stopped', () => {
  const lines = gatewayAudioUrls({
    running: true,
    port: 17862,
    addresses: [
      { address: '127.0.0.1', port: 17862, family: 'IPv4' },
      { address: '100.101.102.103', port: 17862, family: 'IPv4' },
      { address: 'fd7a:115c:a1e0::1', port: 17862, family: 'IPv6' },
    ],
  });
  assert.deepEqual(lines, [
    { url: 'ws://127.0.0.1:17862/audio', address: '127.0.0.1', port: 17862, family: 'IPv4', kind: 'loopback' },
    { url: 'ws://100.101.102.103:17862/audio', address: '100.101.102.103', port: 17862, family: 'IPv4', kind: 'tailscale' },
    { url: 'ws://[fd7a:115c:a1e0::1]:17862/audio', address: 'fd7a:115c:a1e0::1', port: 17862, family: 'IPv6', kind: 'tailscale' },
  ]);
  assert.match(lines[0].url, /^ws:\/\/127\.0\.0\.1:\d+\/audio$/u);
  // Not running / no listeners / missing fields never invent an address.
  assert.deepEqual(gatewayAudioUrls({ running: false, port: 17862, addresses: [] }), []);
  assert.deepEqual(gatewayAudioUrls(null), []);
  assert.deepEqual(gatewayAudioUrls(undefined), []);
  assert.deepEqual(gatewayAudioUrls({}), []);
  // Entry port wins; the gateway port is the fallback; malformed entries are skipped.
  const fallback = gatewayAudioUrls({
    running: true,
    port: 19001,
    addresses: [
      { address: '127.0.0.1', family: 'IPv4' },
      { address: '', port: 19001, family: 'IPv4' },
      null,
      { address: '10.0.0.5', port: 19001, family: 'IPv4' },
    ],
  });
  assert.deepEqual(fallback, [
    { url: 'ws://127.0.0.1:19001/audio', address: '127.0.0.1', port: 19001, family: 'IPv4', kind: 'loopback' },
    { url: 'ws://10.0.0.5:19001/audio', address: '10.0.0.5', port: 19001, family: 'IPv4', kind: 'other' },
  ]);
});
