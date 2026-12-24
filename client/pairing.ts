/**
 * Pure pairing helpers shared by the settings page and its unit tests.
 *
 * The Host returns the exact text that is encoded into the QR code
 * (`pairing.qrcode` -> `payloadText`), Android scans it, and the settings page
 * re-validates it before rendering. Keeping the validation pure and free of
 * runtime imports means `node --test` can load this module directly.
 */
import type { TokenRecord } from './types';

export const PAIRING_VERSION = 1 as const;
export const PAIRING_TEXT_MAX_BYTES = 4096;
export const PAIRING_LABEL_MAX_CHARS = 64;

export interface PairingPayload {
  readonly v: 1;
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

export type PairingHostSource = 'tailscale' | 'loopback';
export type PairingWarning = 'gateway-not-running' | 'loopback-only' | null;

/** Normalized token kind used by the settings token list. */
export type TokenKind = 'device' | 'pairing';

/**
 * Kind of one token record. Hosts before the redeem feature stored only long-lived
 * access tokens and omit `kind`: those records are device tokens. Anything that is not
 * explicitly `'pairing'` is treated as a device token (fail-safe for old records).
 */
export function tokenKindOf(token: Pick<TokenRecord, 'kind'>): TokenKind {
  return token.kind === 'pairing' ? 'pairing' : 'device';
}

/**
 * True when a token record must never be displayed as active: revoked, a pairing token
 * that was already consumed by a redeem (its device-token replacement is a new record
 * with a new id), or past its expiry. Mirrors the Host's default tokens.list filter and
 * also protects against older Hosts or audit lists that return such records.
 */
export function isTokenRetired(token: TokenRecord, nowMs: number): boolean {
  if (token.revokedAt !== undefined) return true;
  if (token.consumedAt !== undefined) return true;
  return typeof token.expiresAt === 'number' && Number.isFinite(token.expiresAt) && token.expiresAt <= nowMs;
}

/**
 * Tokens that should be listed as active, in Host order: long-lived device tokens and
 * pairing tickets that are neither consumed nor expired. A redeemed pairing ticket drops
 * out here while the newly minted device token (different id, same label) is kept.
 */
export function visibleTokenRecords(tokens: readonly TokenRecord[], nowMs: number): TokenRecord[] {
  return tokens.filter((token) => !isTokenRetired(token, nowMs));
}

/** Epoch ms of the last recorded use, or null when the Host does not report it. */
export function tokenLastUsedAt(token: Pick<TokenRecord, 'lastUsedAt'>): number | null {
  const value = token.lastUsedAt;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export interface PairingGatewayAddress {
  readonly address: string;
  readonly port: number;
  readonly family: 'IPv4' | 'IPv6';
}

/** Value returned by the owner-only `pairing.qrcode` RPC. */
export interface PairingQrResult {
  readonly payload: PairingPayload;
  /** Exact JSON string encoded into the QR code. */
  readonly payloadText: string;
  readonly record: TokenRecord;
  /** Epoch ms after which the pairing token is rejected (H-2; older Hosts omit it). */
  readonly expiresAt?: number;
  /** Lifetime in ms the Host applied to the pairing token (H-2; older Hosts omit it). */
  readonly ttlMs?: number;
  /** Short human-readable redeem hint from newer Hosts (`扫码后手机将自动兑换为设备令牌`). */
  readonly redeemHint?: string;
  readonly host: string;
  readonly label: string;
  readonly hostSource: PairingHostSource;
  readonly reachable: boolean;
  readonly warning: PairingWarning;
  readonly gateway: {
    readonly running: boolean;
    readonly port: number;
    readonly addresses: readonly PairingGatewayAddress[];
  };
  readonly qr: {
    readonly version: number | null;
    readonly ecl: 'M';
    readonly byteLength: number;
    readonly maxBytes: number;
  };
}

export type PairingParseResult =
  | { readonly ok: true; readonly payload: PairingPayload }
  | { readonly ok: false; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripBrackets(raw: string): string {
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

/** UTF-8 byte length of a string (lone surrogates count as U+FFFD, 3 bytes). */
export function utf8ByteLength(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) total += 1;
    else if (code < 0x800) total += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        total += 4;
        i++;
      } else {
        total += 3;
      }
    } else total += 3;
  }
  return total;
}

function isTailscaleIpv4(value: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)) return false;
  const parts = value.split('.').map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 100 && (parts[1] as number) >= 64 && (parts[1] as number) <= 127;
}

function isTailscaleIpv6(value: string): boolean {
  const lower = value.toLowerCase();
  if (!lower.includes(':')) return false;
  // Expand a leading "::" so fd7a:115c:a1e0::1 still exposes its first three hextets.
  const [head] = lower.split('::');
  const hextets = (head ?? '').split(':');
  const normalize = (part: string): string => part.padStart(4, '0');
  return normalize(hextets[0] ?? '') === 'fd7a'
    && normalize(hextets[1] ?? '') === '115c'
    && normalize(hextets[2] ?? '') === 'a1e0';
}

/** Cleartext ws:// is only allowed to Tailscale private ranges or loopback. */
export function isAllowedPairingCleartextHost(host: string): boolean {
  const value = stripBrackets(host.trim()).toLowerCase();
  if (value === 'localhost' || value === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value)) return true;
  if (value.endsWith('.ts.net') && value.length > '.ts.net'.length) return true;
  return isTailscaleIpv4(value) || isTailscaleIpv6(value);
}

function invalid(message: string): PairingParseResult {
  return { ok: false, message };
}

/**
 * Validate a pairing text (QR content from the Host, or a pasted payload).
 * Mirrors the Host `parsePairingPayload` and Android `PairingPayload` rules:
 * v1 only, ws:// or wss:// host without credentials/query/fragment/other
 * paths, cleartext only to Tailscale/loopback, token non-empty without
 * whitespace/control characters.
 */
export function parsePairingText(raw: unknown): PairingParseResult {
  if (typeof raw !== 'string') return invalid('配对内容必须是字符串');
  const text = raw.trim();
  if (text.length === 0) return invalid('配对内容为空');
  if (utf8ByteLength(text) > PAIRING_TEXT_MAX_BYTES) return invalid('配对内容过长');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid('配对内容不是合法 JSON');
  }
  if (!isRecord(value)) return invalid('配对内容必须是 JSON 对象');
  if (value.v !== PAIRING_VERSION) return invalid('仅支持 v: 1 的配对内容');
  if (typeof value.host !== 'string' || value.host.length === 0 || value.host.length > 512) {
    return invalid('配对内容缺少合法的 host');
  }
  if (typeof value.token !== 'string' || value.token.length === 0 || value.token.length > 512) {
    return invalid('配对内容缺少访问令牌');
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(value.token)) return invalid('访问令牌不能包含空白或控制字符');
  if (value.label !== undefined && typeof value.label !== 'string') return invalid('label 必须是字符串');
  const label = typeof value.label === 'string' ? value.label : '';
  if (Array.from(label).length > 128) return invalid('label 过长');

  const hostText = value.host.trim();
  if (hostText.length === 0 || /[\s\u0000-\u001f\u007f]/u.test(hostText)) return invalid('host 不能包含空白或控制字符');
  let url: URL;
  try {
    url = new URL(hostText);
  } catch {
    return invalid('host 不是合法的 ws:// 或 wss:// 地址');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return invalid('host 仅支持 ws:// 或 wss:// 地址');
  if (url.username.length > 0 || url.password.length > 0) return invalid('host 不能包含用户名或密码');
  if (url.search.length > 0 || url.hash.length > 0) return invalid('host 不能带查询参数或片段');
  if (url.pathname !== '/' && url.pathname !== '' && url.pathname !== '/audio') return invalid('host 只能包含 /audio 路径');
  const bare = stripBrackets(url.hostname).toLowerCase();
  if (bare.length === 0) return invalid('host 缺少主机名');
  if (url.protocol === 'ws:' && !isAllowedPairingCleartextHost(bare)) {
    return invalid('明文 ws:// 仅允许 Tailscale 私网地址或本机回环');
  }
  return { ok: true, payload: { v: PAIRING_VERSION, host: hostText, token: value.token, label } };
}

export interface GatewayAddressLine {
  readonly url: string;
  readonly address: string;
  readonly port: number;
  readonly family: 'IPv4' | 'IPv6';
  readonly kind: 'loopback' | 'tailscale' | 'other';
}

/**
 * Human-readable WebSocket URLs for the gateway's currently bound listeners
 * (from `gateway.candidates.addresses`). Nothing is invented when the gateway
 * is not running: an empty list simply means no listener is bound yet.
 */
export function gatewayAudioUrls(
  gateway: { readonly running?: boolean; readonly port?: number | null; readonly addresses?: readonly unknown[] } | null | undefined,
): GatewayAddressLine[] {
  if (!isRecord(gateway)) return [];
  const addresses = Array.isArray(gateway.addresses) ? gateway.addresses : [];
  const lines: GatewayAddressLine[] = [];
  for (const entry of addresses) {
    if (!isRecord(entry)) continue;
    if (typeof entry.address !== 'string' || entry.address.length === 0) continue;
    const port = typeof entry.port === 'number' && Number.isInteger(entry.port) && entry.port >= 1 && entry.port <= 65535
      ? entry.port
      : (typeof gateway.port === 'number' && Number.isInteger(gateway.port) && gateway.port >= 1 && gateway.port <= 65535 ? gateway.port : null);
    if (port === null) continue;
    const bare = stripBrackets(entry.address.trim());
    if (bare.length === 0) continue;
    const bracketed = bare.includes(':') ? `[${bare}]` : bare;
    const family: 'IPv4' | 'IPv6' = entry.family === 'IPv6' || bare.includes(':') ? 'IPv6' : 'IPv4';
    const kind: GatewayAddressLine['kind'] = bare === '::1' || /^127\./u.test(bare)
      ? 'loopback'
      : (isAllowedPairingCleartextHost(bare) ? 'tailscale' : 'other');
    lines.push({ url: `ws://${bracketed}:${port}/audio`, address: bare, port, family, kind });
  }
  return lines;
}
