/**
 * Pure Tailscale address discovery.
 *
 * The settings page should not make the owner hunt for their Tailscale IP:
 * on every `gateway.candidates` call we inspect `os.networkInterfaces()` and
 * keep only addresses that are inside Tailscale's own ranges:
 *   - IPv4: 100.64.0.0/10  (CGNAT range Tailscale assigns from)
 *   - IPv6: fd7a:115c:a1e0::/48  (Tailscale's ULA prefix)
 *
 * No `tailscale` CLI is invoked, no network probe is made, and addresses from
 * any other interface range are never offered. Interface data is injectable so
 * the filter is unit-testable without a real Tailscale network.
 */
import * as net from 'node:net';
import * as os from 'node:os';

export interface TailscaleCandidate {
  readonly address: string;
  readonly family: 'IPv4' | 'IPv6';
  /** Operating-system interface name that carries the address (for display only). */
  readonly interface: string;
}

export type NetworkInterfaceMap = ReturnType<typeof os.networkInterfaces>;

function stripZone(value: string): string {
  const zone = value.indexOf('%');
  return zone >= 0 ? value.slice(0, zone) : value;
}

/** True for the Tailscale IPv4 CGNAT range 100.64.0.0/10. */
export function isTailscaleIpv4(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!net.isIPv4(value)) return false;
  const parts = value.split('.');
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

/** True for the Tailscale IPv6 prefix fd7a:115c:a1e0::/48. */
export function isTailscaleIpv6(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const value = stripZone(raw.trim()).toLowerCase();
  if (!net.isIPv6(value)) return false;
  const hextets = value.split(':');
  if (hextets.length < 3) return false;
  const normalize = (part: string): string => part.padStart(4, '0');
  return normalize(hextets[0] as string) === 'fd7a'
    && normalize(hextets[1] as string) === '115c'
    && normalize(hextets[2] as string) === 'a1e0';
}

/**
 * Return the local addresses that fall inside Tailscale's ranges.
 *
 * `interfaces` defaults to `os.networkInterfaces()`; pass a fake map in tests.
 * Loopback/internal entries are skipped, IPv6 zone suffixes are stripped,
 * duplicates are collapsed, and IPv4 candidates are listed before IPv6 ones.
 */
export function detectTailscaleCandidates(interfaces: NetworkInterfaceMap = os.networkInterfaces()): TailscaleCandidate[] {
  const found: TailscaleCandidate[] = [];
  const seen = new Set<string>();
  if (interfaces === null || typeof interfaces !== 'object') return found;
  let ifaceNames: string[];
  try {
    ifaceNames = Object.keys(interfaces);
  } catch {
    return found;
  }
  for (const iface of ifaceNames) {
    const entries = interfaces[iface];
    if (!Array.isArray(entries)) continue;
    for (const info of entries) {
      if (info === null || typeof info !== 'object' || info.internal === true) continue;
      const rawAddress = typeof info.address === 'string' ? info.address.trim() : '';
      if (rawAddress.length === 0) continue;
      const address = stripZone(rawAddress);
      const familyValue: unknown = info.family;
      const isV4 = familyValue === 'IPv4' || familyValue === 4 || net.isIPv4(address);
      const isV6 = familyValue === 'IPv6' || familyValue === 6 || net.isIPv6(address);
      let family: 'IPv4' | 'IPv6' | null = null;
      if (isV4 && isTailscaleIpv4(address)) family = 'IPv4';
      else if (isV6 && isTailscaleIpv6(address)) family = 'IPv6';
      if (family === null) continue;
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ address, family, interface: iface });
    }
  }
  const rank = (candidate: TailscaleCandidate): number => (candidate.family === 'IPv4' ? 0 : 1);
  const ipv4Value = (address: string): number => address.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
  found.sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank !== 0) return byRank;
    if (left.family === 'IPv4' && right.family === 'IPv4') return ipv4Value(left.address) - ipv4Value(right.address);
    return left.address.localeCompare(right.address);
  });
  return found;
}
