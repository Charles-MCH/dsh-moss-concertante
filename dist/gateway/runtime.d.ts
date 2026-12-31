/**
 * Process-local gateway runtime registry shared by the plugin entry (which
 * owns the RemoteGateway instance) and the RPC control plane (which cannot
 * reach that instance because the manager constructs the ControlPlane).
 *
 * It carries only non-secret state (bound addresses / running flag / whether
 * Tailscale is active) plus the one-time plaintext of an automatically created
 * first-run token, which is handed to the first `gateway.candidates` caller
 * and then wiped from memory.
 */
import type { CreatedToken } from '../store.js';
export interface GatewayRuntimeAddress {
    readonly address: string;
    readonly port: number;
    readonly family: 'IPv4' | 'IPv6';
}
export interface GatewayRuntimeInfo {
    readonly running: boolean;
    readonly port: number | null;
    readonly addresses: readonly GatewayRuntimeAddress[];
    readonly tailscaleEnabled: boolean;
    readonly tailscaleAddress: string | null;
}
/** Record what the gateway is currently bound to (called by src/index.ts). */
export declare function setGatewayRuntime(info: GatewayRuntimeInfo): void;
/** Snapshot copy of the current gateway runtime facts. */
export declare function getGatewayRuntime(): GatewayRuntimeInfo;
/** Clear both the runtime facts and any unread auto-token plaintext (plugin unload / tests). */
export declare function clearGatewayRuntime(): void;
/** Hold the plaintext of a freshly auto-created token until the UI asks for it once. */
export declare function setPendingAutoToken(token: CreatedToken | null): void;
/** Take (and clear) the pending auto-token plaintext; the second call returns null. */
export declare function takePendingAutoToken(): CreatedToken | null;
/**
 * Read the pending auto-token plaintext WITHOUT clearing it (a copy). Used by
 * `gateway.candidates` to build its response first and only `take` the
 * plaintext once the request was not aborted (L2).
 */
export declare function peekPendingAutoToken(): CreatedToken | null;
/** True while an unread auto-token plaintext is waiting. */
export declare function hasPendingAutoToken(): boolean;
