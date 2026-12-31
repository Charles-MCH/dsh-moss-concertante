const STOPPED = {
    running: false,
    port: null,
    addresses: [],
    tailscaleEnabled: false,
    tailscaleAddress: null,
};
let runtime = STOPPED;
let pendingAutoToken = null;
/** Record what the gateway is currently bound to (called by src/index.ts). */
export function setGatewayRuntime(info) {
    runtime = {
        running: info.running === true,
        port: typeof info.port === 'number' && Number.isInteger(info.port) && info.port > 0 ? info.port : null,
        addresses: Array.isArray(info.addresses)
            ? info.addresses.map((entry) => ({ address: entry.address, port: entry.port, family: entry.family }))
            : [],
        tailscaleEnabled: info.tailscaleEnabled === true,
        tailscaleAddress: typeof info.tailscaleAddress === 'string' && info.tailscaleAddress.length > 0 ? info.tailscaleAddress : null,
    };
}
/** Snapshot copy of the current gateway runtime facts. */
export function getGatewayRuntime() {
    return { ...runtime, addresses: runtime.addresses.map((entry) => ({ ...entry })) };
}
/** Clear both the runtime facts and any unread auto-token plaintext (plugin unload / tests). */
export function clearGatewayRuntime() {
    runtime = STOPPED;
    pendingAutoToken = null;
}
/** Hold the plaintext of a freshly auto-created token until the UI asks for it once. */
export function setPendingAutoToken(token) {
    pendingAutoToken = token === null || typeof token !== 'object'
        ? null
        : { token: token.token, record: { ...token.record } };
}
/** Take (and clear) the pending auto-token plaintext; the second call returns null. */
export function takePendingAutoToken() {
    const current = pendingAutoToken;
    pendingAutoToken = null;
    return current === null ? null : { token: current.token, record: { ...current.record } };
}
/**
 * Read the pending auto-token plaintext WITHOUT clearing it (a copy). Used by
 * `gateway.candidates` to build its response first and only `take` the
 * plaintext once the request was not aborted (L2).
 */
export function peekPendingAutoToken() {
    const current = pendingAutoToken;
    return current === null ? null : { token: current.token, record: { ...current.record } };
}
/** True while an unread auto-token plaintext is waiting. */
export function hasPendingAutoToken() {
    return pendingAutoToken !== null;
}
//# sourceMappingURL=runtime.js.map