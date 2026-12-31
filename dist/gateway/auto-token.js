/**
 * Single-flight table keyed by the token store instance. Concurrent callers
 * (for example two settings save requests racing the false->true Tailscale
 * transition) share one list+create round so at most one `auto` token is
 * minted (L3). The entry is removed as soon as the round settles.
 */
const inFlight = new WeakMap();
function singleFlight(store, task) {
    if (store === null || (typeof store !== 'object' && typeof store !== 'function'))
        return task();
    const existing = inFlight.get(store);
    if (existing !== undefined)
        return existing;
    let pending;
    pending = task().finally(() => {
        if (inFlight.get(store) === pending)
            inFlight.delete(store);
    });
    inFlight.set(store, pending);
    return pending;
}
/** True when at least one token exists and has not been revoked. */
export function hasActiveGatewayToken(records) {
    if (!Array.isArray(records))
        return false;
    return records.some((record) => record !== null && typeof record === 'object' && typeof record.id === 'string' && record.revokedAt === undefined);
}
/**
 * First gateway start: create the label-`auto` token only when NO token record
 * exists at all (active or revoked). Once any token has ever existed — even if
 * the owner later revoked everything — restarts never mint another one.
 */
export async function ensureFirstRunToken(store) {
    return singleFlight(store, async () => {
        const existing = await store.listTokens();
        if (!Array.isArray(existing) || existing.length > 0)
            return null;
        return store.createToken('auto');
    });
}
/**
 * Remote access enabled (tailscaleEnabled false -> true): create the
 * label-`auto` token only when there is no active (non-revoked) token.
 */
export async function ensureActiveToken(store) {
    return singleFlight(store, async () => {
        const existing = await store.listTokens();
        if (hasActiveGatewayToken(existing))
            return null;
        return store.createToken('auto');
    });
}
//# sourceMappingURL=auto-token.js.map