/**
 * Unit tests for the pure token-list helpers in `client/pairing.ts`: device vs pairing
 * kinds, hiding revoked/expired/consumed pairing tickets, the redeemed-device replacement
 * (new id, same label) and optional last-used metadata.
 *
 * Run with: `node --test client/__tests__/` (Node loads the .ts source via type stripping).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isTokenRetired,
  tokenKindOf,
  tokenLastUsedAt,
  visibleTokenRecords,
} from '../pairing.ts';

const NOW = 1_800_000_000_000;

const device = { id: 'dev-1', tokenHash: 'h1', label: 'my phone', createdAt: NOW - 1000, kind: 'device' };
const legacy = { id: 'legacy-1', tokenHash: 'h2', label: 'old laptop', createdAt: NOW - 2000 };
const pairingLive = { id: 'pair-1', tokenHash: 'h3', label: 'pending', createdAt: NOW - 500, kind: 'pairing', expiresAt: NOW + 900_000 };

test('tokenKindOf treats pairing records as pairing and everything else as a device token', () => {
  assert.equal(tokenKindOf({ kind: 'pairing' }), 'pairing');
  assert.equal(tokenKindOf({ kind: 'device' }), 'device');
  // Legacy Hosts omit kind: those records are long-lived device tokens.
  assert.equal(tokenKindOf({}), 'device');
  assert.equal(tokenKindOf({ kind: undefined }), 'device');
  assert.equal(tokenKindOf({ kind: 'something-else' }), 'device');
  assert.equal(tokenKindOf(legacy), 'device');
});

test('isTokenRetired hides revoked, consumed and expired records only', () => {
  assert.equal(isTokenRetired(device, NOW), false);
  assert.equal(isTokenRetired(legacy, NOW), false);
  assert.equal(isTokenRetired(pairingLive, NOW), false);

  assert.equal(isTokenRetired({ ...device, revokedAt: NOW - 1 }, NOW), true);
  assert.equal(isTokenRetired({ ...pairingLive, revokedAt: NOW - 1 }, NOW), true);
  // A consumed pairing ticket is retired even if an older Host omits revokedAt.
  assert.equal(isTokenRetired({ ...pairingLive, consumedAt: NOW - 1 }, NOW), true);
  assert.equal(isTokenRetired({ ...pairingLive, consumedAt: NOW - 1, revokedAt: NOW - 1 }, NOW), true);
  // Expiry hides pairing tickets; the boundary instant counts as expired.
  assert.equal(isTokenRetired({ ...pairingLive, expiresAt: NOW - 1 }, NOW), true);
  assert.equal(isTokenRetired({ ...pairingLive, expiresAt: NOW }, NOW), true);
  assert.equal(isTokenRetired({ ...pairingLive, expiresAt: NOW + 1 }, NOW), false);
  // A legacy record has no expiresAt/consumedAt and stays visible.
  assert.equal(isTokenRetired(legacy, NOW), false);
});

test('visibleTokenRecords keeps order and swaps a redeemed pairing ticket for its new device record', () => {
  const beforeRedeem = [
    device,
    legacy,
    pairingLive,
    { ...pairingLive, id: 'pair-old', expiresAt: NOW - 1 },
    { ...pairingLive, id: 'pair-redeemed', consumedAt: NOW - 5, revokedAt: NOW - 5 },
    { ...device, id: 'dev-revoked', revokedAt: NOW - 5 },
  ];
  assert.deepEqual(visibleTokenRecords(beforeRedeem, NOW).map((token) => token.id), ['dev-1', 'legacy-1', 'pair-1']);

  // Host redeem semantics: the pairing record keeps its id and gains consumedAt+revokedAt;
  // the minted device token is a NEW record with a NEW id and the same label, no expiry.
  const redeemedDevice = { id: 'dev-new', tokenHash: 'h4', label: 'pending', createdAt: NOW + 5, kind: 'device' };
  const afterRedeem = [
    device,
    legacy,
    { ...pairingLive, consumedAt: NOW + 5, revokedAt: NOW + 5 },
    redeemedDevice,
    { ...pairingLive, id: 'pair-old', expiresAt: NOW - 1 },
  ];
  const visible = visibleTokenRecords(afterRedeem, NOW);
  assert.deepEqual(visible.map((token) => token.id), ['dev-1', 'legacy-1', 'dev-new']);
  assert.equal(visible.some((token) => token.id === 'pair-1'), false);
  assert.equal(tokenKindOf(visible.find((token) => token.id === 'dev-new')), 'device');
  // The replacement device token is not expired even though the pairing ticket was.
  assert.equal(visible.some((token) => token.id === 'dev-new' && token.expiresAt === undefined), true);
});

test('tokenLastUsedAt accepts only positive finite timestamps', () => {
  assert.equal(tokenLastUsedAt({ lastUsedAt: NOW - 10 }), NOW - 10);
  assert.equal(tokenLastUsedAt({}), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: undefined }), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: 0 }), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: -1 }), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: Number.NaN }), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: Number.POSITIVE_INFINITY }), null);
  assert.equal(tokenLastUsedAt({ lastUsedAt: '1800000000000' }), null);
});
