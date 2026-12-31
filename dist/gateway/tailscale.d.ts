import * as os from 'node:os';
export interface TailscaleCandidate {
    readonly address: string;
    readonly family: 'IPv4' | 'IPv6';
    /** Operating-system interface name that carries the address (for display only). */
    readonly interface: string;
}
export type NetworkInterfaceMap = ReturnType<typeof os.networkInterfaces>;
/** True for the Tailscale IPv4 CGNAT range 100.64.0.0/10. */
export declare function isTailscaleIpv4(raw: string): boolean;
/** True for the Tailscale IPv6 prefix fd7a:115c:a1e0::/48. */
export declare function isTailscaleIpv6(raw: string): boolean;
/**
 * Return the local addresses that fall inside Tailscale's ranges.
 *
 * `interfaces` defaults to `os.networkInterfaces()`; pass a fake map in tests.
 * Loopback/internal entries are skipped, IPv6 zone suffixes are stripped,
 * duplicates are collapsed, and IPv4 candidates are listed before IPv6 ones.
 */
export declare function detectTailscaleCandidates(interfaces?: NetworkInterfaceMap): TailscaleCandidate[];
