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

const STOPPED: GatewayRuntimeInfo = {
  running: false,
  port: null,
  addresses: [],
  tailscaleEnabled: false,
  tailscaleAddress: null,
};

let runtime: GatewayRuntimeInfo = STOPPED;
let pendingAutoToken: CreatedToken | null = null;

/** Record what the gateway is currently bound to (called by src/index.ts). */
export function setGatewayRuntime(info: GatewayRuntimeInfo): void {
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
export function getGatewayRuntime(): GatewayRuntimeInfo {
  return { ...runtime, addresses: runtime.addresses.map((entry) => ({ ...entry })) };
}

/** Clear both the runtime facts and any unread auto-token plaintext (plugin unload / tests). */
export function clearGatewayRuntime(): void {
  runtime = STOPPED;
  pendingAutoToken = null;
}

/** Hold the plaintext of a freshly auto-created token until the UI asks for it once. */
export function setPendingAutoToken(token: CreatedToken | null): void {
  pendingAutoToken = token === null || typeof token !== 'object'
    ? null
    : { token: token.token, record: { ...token.record } };
}

/** Take (and clear) the pending auto-token plaintext; the second call returns null. */
export function takePendingAutoToken(): CreatedToken | null {
  const current = pendingAutoToken;
  pendingAutoToken = null;
  return current === null ? null : { token: current.token, record: { ...current.record } };
}

/**
 * Read the pending auto-token plaintext WITHOUT clearing it (a copy). Used by
 * `gateway.candidates` to build its response first and only `take` the
 * plaintext once the request was not aborted (L2).
 */
export function peekPendingAutoToken(): CreatedToken | null {
  const current = pendingAutoToken;
  return current === null ? null : { token: current.token, record: { ...current.record } };
}

/** True while an unread auto-token plaintext is waiting. */
export function hasPendingAutoToken(): boolean {
  return pendingAutoToken !== null;
}
