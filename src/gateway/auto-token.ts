/**
 * First-run / first-enable automatic gateway token generation.
 *
 * The remote-access surface is useless without a token, and the owner should
 * not have to discover the "create token" button before the feature works.
 * These helpers are deliberately small and side-effect free so both the plugin
 * entry (first gateway start) and the RPC control plane (enabling Tailscale)
 * share the exact same "only when needed" rules and tests can drive them with
 * a fake token store.
 */
import type { CreatedToken, GatewayTokenRecord } from '../store.js';

/** The subset of the plugin store needed to decide and create a token. */
export interface TokenAdminPort {
  listTokens(): Promise<GatewayTokenRecord[]>;
  createToken(label: string): Promise<CreatedToken>;
}

/**
 * Single-flight table keyed by the token store instance. Concurrent callers
 * (for example two settings save requests racing the false->true Tailscale
 * transition) share one list+create round so at most one `auto` token is
 * minted (L3). The entry is removed as soon as the round settles.
 */
const inFlight = new WeakMap<object, Promise<CreatedToken | null>>();

function singleFlight(store: TokenAdminPort, task: () => Promise<CreatedToken | null>): Promise<CreatedToken | null> {
  if (store === null || (typeof store !== 'object' && typeof store !== 'function')) return task();
  const existing = inFlight.get(store as unknown as object);
  if (existing !== undefined) return existing;
  let pending: Promise<CreatedToken | null>;
  pending = task().finally(() => {
    if (inFlight.get(store as unknown as object) === pending) inFlight.delete(store as unknown as object);
  });
  inFlight.set(store as unknown as object, pending);
  return pending;
}

/** True when at least one token exists and has not been revoked. */
export function hasActiveGatewayToken(records: readonly GatewayTokenRecord[]): boolean {
  if (!Array.isArray(records)) return false;
  return records.some(
    (record) => record !== null && typeof record === 'object' && typeof record.id === 'string' && record.revokedAt === undefined,
  );
}

/**
 * First gateway start: create the label-`auto` token only when NO token record
 * exists at all (active or revoked). Once any token has ever existed — even if
 * the owner later revoked everything — restarts never mint another one.
 */
export async function ensureFirstRunToken(store: TokenAdminPort): Promise<CreatedToken | null> {
  return singleFlight(store, async () => {
    const existing = await store.listTokens();
    if (!Array.isArray(existing) || existing.length > 0) return null;
    return store.createToken('auto');
  });
}

/**
 * Remote access enabled (tailscaleEnabled false -> true): create the
 * label-`auto` token only when there is no active (non-revoked) token.
 */
export async function ensureActiveToken(store: TokenAdminPort): Promise<CreatedToken | null> {
  return singleFlight(store, async () => {
    const existing = await store.listTokens();
    if (hasActiveGatewayToken(existing)) return null;
    return store.createToken('auto');
  });
}
