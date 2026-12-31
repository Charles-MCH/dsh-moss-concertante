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
/** True when at least one token exists and has not been revoked. */
export declare function hasActiveGatewayToken(records: readonly GatewayTokenRecord[]): boolean;
/**
 * First gateway start: create the label-`auto` token only when NO token record
 * exists at all (active or revoked). Once any token has ever existed — even if
 * the owner later revoked everything — restarts never mint another one.
 */
export declare function ensureFirstRunToken(store: TokenAdminPort): Promise<CreatedToken | null>;
/**
 * Remote access enabled (tailscaleEnabled false -> true): create the
 * label-`auto` token only when there is no active (non-revoked) token.
 */
export declare function ensureActiveToken(store: TokenAdminPort): Promise<CreatedToken | null>;
