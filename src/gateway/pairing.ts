/**
 * QR pairing helpers for the remote gateway (Host side).
 *
 * The owner never has to type a gateway token or a Tailscale address on the
 * phone: the settings page asks the Host for a short-lived pairing payload and
 * renders it as a QR code; the Android client scans it, validates it with the
 * same HostAddress rules it uses for manual entry and fills in host + token.
 *
 * Pairing payload (v1, the exact text encoded in the QR code):
 *   {"v":1,"host":"ws://100.64.1.2:17862","token":"mlg_...","label":"pairing-2026-12-20"}
 *
 * Design constraints:
 *  - The payload carries the plaintext token (it is what the phone needs), so
 *    the Host always mints a *new* token for it and only returns the plaintext
 *    once, exactly like `tokens.create`. Existing tokens can never be recovered
 *    (only their sha256 hash is stored).
 *  - Pairing token lifecycle (H-2 + device-token redemption): the token in the
 *    QR code is a SHORT-LIVED, ONE-TIME pairing credential (`kind:'pairing'`).
 *    It is minted with a short TTL ({@link PAIRING_TOKEN_TTL_MS}, default
 *    15 min, configurable per request via `pairing.qrcode {ttlMs}`), the store
 *    rejects it once `expiresAt` passes, and the settings page proactively
 *    revokes it when the QR modal closes or its 60 s display timer fires.
 *    After scanning, the phone IMMEDIATELY calls `POST /pairing/redeem`
 *    ({@link PAIRING_REDEEM_PATH}) with the pairing token as its Bearer: the
 *    Host consumes the pairing record (`consumedAt` + `revokedAt`) and returns
 *    a NEW long-lived device token (`kind:'device'`, same label, new id, no
 *    expiry) that replaces it for all later connections. A pairing token is
 *    accepted ONLY by the redeem endpoint; revoking the pairing record id
 *    (e.g. when the QR modal closes after a successful redeem) never revokes
 *    the device token. To force a re-pair, revoke the device token from the
 *    settings token list.
 *  - `host` prefers the bound Tailscale listener, never a public/LAN address.
 *    When only loopback is available the payload still says so (`loopback-only`
 *    / `gateway-not-running` warnings) so the UI can warn before the owner scans
 *    a code that could not work from the phone.
 *  - A pairing payload must fit in a version-10, ECC-M QR code (213 bytes in
 *    byte mode). Oversized custom labels are rejected BEFORE a token is minted.
 *  - This module is pure (no network, no store, no clock except the explicit
 *    `now` argument of {@link defaultPairingLabel}) so it is fully unit-testable.
 */
import { Buffer } from 'node:buffer';
import * as net from 'node:net';
import type { GatewayRuntimeInfo } from './runtime.js';

/** Current pairing payload schema version. */
export const PAIRING_VERSION = 1 as const;
/** Loopback address used when no Tailscale listener is bound. */
export const PAIRING_LOOPBACK_HOST = '127.0.0.1';
/** Default gateway port (mirrors GATEWAY_DEFAULTS.port without importing server.ts). */
export const PAIRING_DEFAULT_PORT = 17862;
/** Longest accepted custom pairing label (Unicode code points). */
export const PAIRING_LABEL_MAX_CHARS = 64;
/** Highest QR version the client encoder generates (see client/qrcode.ts). */
export const PAIRING_QR_MAX_VERSION = 10;
/**
 * Byte-mode character capacities for QR versions 1..10 at ECC level M,
 * including the 4 mode bits and the 8-bit (v1..9) / 16-bit (v10) count field.
 * Version 10-M therefore carries at most 213 UTF-8 bytes in byte mode.
 */
export const QR_BYTE_CAPACITY_M: readonly number[] = Object.freeze([14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
/** Maximum UTF-8 payload bytes a pairing QR code can carry. */
export const PAIRING_MAX_PAYLOAD_BYTES = 213;
/** Hard cap on a scanned/pasted pairing text (bytes) before JSON parsing. */
export const PAIRING_TEXT_MAX_BYTES = 4096;
/** Default lifetime of a token minted by `pairing.qrcode`: 15 minutes (H-2). */
export const PAIRING_TOKEN_TTL_MS = 15 * 60_000;
/** Shortest accepted pairing-token lifetime (1 minute). */
export const PAIRING_TOKEN_TTL_MIN_MS = 60_000;
/** Longest accepted pairing-token lifetime (24 hours). */
export const PAIRING_TOKEN_TTL_MAX_MS = 24 * 60 * 60_000;
/** HTTP path the phone calls right after scanning to exchange the pairing token. */
export const PAIRING_REDEEM_PATH = '/pairing/redeem';
/** Owner-facing hint returned by `pairing.qrcode` (and shown near the QR code). */
export const PAIRING_REDEEM_HINT = '扫码后手机将自动兑换为设备令牌';

/**
 * Resolve the optional `ttlMs` of a `pairing.qrcode` request. Missing/null
 * uses {@link PAIRING_TOKEN_TTL_MS}; anything else must be an integer in
 * [PAIRING_TOKEN_TTL_MIN_MS, PAIRING_TOKEN_TTL_MAX_MS] or null is returned
 * (the caller rejects it with bad-request; oversized TTLs are never silently
 * clamped into something that looks valid).
 */
export function normalizePairingTokenTtlMs(raw: unknown): number | null {
  if (raw === undefined || raw === null) return PAIRING_TOKEN_TTL_MS;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < PAIRING_TOKEN_TTL_MIN_MS || raw > PAIRING_TOKEN_TTL_MAX_MS) {
    return null;
  }
  return raw;
}

export interface PairingPayload {
  readonly v: 1;
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

/** The subset of PluginSettings.gateway the pairing host selection reads. */
export interface PairingGatewaySettings {
  readonly port?: unknown;
  readonly tailscaleEnabled?: unknown;
  readonly tailscaleAddress?: unknown;
}

export type PairingHostSource = 'tailscale' | 'loopback';
export type PairingWarning = 'gateway-not-running' | 'loopback-only' | null;

export interface PairingHostInfo {
  /** `ws://<host>:<port>` (IPv6 literals bracketed), never containing a token. */
  readonly host: string;
  readonly source: PairingHostSource;
  /** Bare address literal chosen for the host (no brackets/scheme). */
  readonly address: string;
  readonly port: number;
  /** True only when a non-loopback (Tailscale) listener is actually bound. */
  readonly reachable: boolean;
  readonly gatewayRunning: boolean;
  readonly warning: PairingWarning;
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

/** Accepts only 1..65535 integers; everything else yields null. */
export function normalizeGatewayPort(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : null;
}

/**
 * Default label for a pairing-created token: `pairing-YYYY-MM-DD` (UTC date).
 * Re-generated on every pairing click, so a fresh token is always minted.
 */
export function defaultPairingLabel(now: Date = new Date()): string {
  const date = Number.isFinite(now.getTime()) ? now : new Date();
  return `pairing-${date.toISOString().slice(0, 10)}`;
}

/**
 * Normalize a configured/observed address to a bare host literal (no scheme,
 * brackets, port, zone or path), or null when it is not a plausible host.
 */
export function addressLiteral(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (value.length === 0) return null;
  if (value.includes('://')) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  }
  value = value.split('/')[0]?.split('?')[0]?.split('#')[0] ?? '';
  value = stripBrackets(value);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  value = value.toLowerCase();
  if (value.length === 0 || value.length > 255) return null;
  if (net.isIPv4(value) || net.isIPv6(value)) return value;
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u.test(value)) return value;
  return null;
}

/** `ws://<literal>:<port>` with IPv6 literals bracketed. */
export function formatWsHost(address: string, port: number): string {
  const literal = addressLiteral(address);
  const bare = literal ?? PAIRING_LOOPBACK_HOST;
  const bracketed = net.isIPv6(bare) ? `[${bare}]` : bare;
  return `ws://${bracketed}:${port}`;
}

function isLoopbackLiteral(literal: string): boolean {
  const value = literal.toLowerCase();
  if (value === 'localhost' || value === '::1') return true;
  return net.isIPv4(value) && value.startsWith('127.');
}

/** True for the Tailscale IPv4 CGNAT range 100.64.0.0/10. */
function isTailscaleIpv4(literal: string): boolean {
  if (!net.isIPv4(literal)) return false;
  const parts = literal.split('.');
  return Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
}

/** True for the Tailscale IPv6 ULA prefix fd7a:115c:a1e0::/48. */
function isTailscaleIpv6(literal: string): boolean {
  const value = literal.toLowerCase();
  if (!net.isIPv6(value)) return false;
  const hextets = value.split(':');
  if (hextets.length < 3) return false;
  const normalize = (part: string): string => part.padStart(4, '0');
  return normalize(hextets[0] as string) === 'fd7a'
    && normalize(hextets[1] as string) === '115c'
    && normalize(hextets[2] as string) === 'a1e0';
}

/** Cleartext ws:// is only allowed to Tailscale private ranges or loopback (mirrors the Android HostAddress rule). */
export function isAllowedPairingCleartextHost(bareHost: string): boolean {
  const value = stripBrackets(bareHost.trim()).toLowerCase();
  if (value === 'localhost' || value === '::1') return true;
  if (net.isIPv4(value) && value.startsWith('127.')) return true;
  if (value.endsWith('.ts.net') && value.length > '.ts.net'.length) return true;
  return isTailscaleIpv4(value) || isTailscaleIpv6(value);
}

/**
 * Pick the host a phone should use for pairing.
 *
 * Running gateway: prefer a bound non-loopback listener (the explicit Tailscale
 * listener); otherwise report loopback with `loopback-only`.
 * Stopped gateway: fall back to the saved settings (Tailscale address only when
 * explicitly enabled + configured, else loopback) and report
 * `gateway-not-running` because nothing is listening yet.
 */
export function selectPairingHost(
  runtime: GatewayRuntimeInfo | null | undefined,
  settings: PairingGatewaySettings | null | undefined,
): PairingHostInfo {
  const rt = isRecord(runtime) ? runtime : null;
  const gw: PairingGatewaySettings = isRecord(settings) ? settings : {};
  const running = rt?.running === true;
  const configuredPort = normalizeGatewayPort(gw.port) ?? PAIRING_DEFAULT_PORT;
  const runtimeEntries = Array.isArray(rt?.addresses) ? rt.addresses : [];

  if (running && rt !== null) {
    for (const entry of runtimeEntries) {
      if (!isRecord(entry)) continue;
      const literal = addressLiteral(entry.address);
      if (literal === null || isLoopbackLiteral(literal)) continue;
      const port = normalizeGatewayPort(entry.port) ?? normalizeGatewayPort(rt.port) ?? configuredPort;
      return {
        host: formatWsHost(literal, port),
        source: 'tailscale',
        address: literal,
        port,
        reachable: true,
        gatewayRunning: true,
        warning: null,
      };
    }
    const firstPort = runtimeEntries.length > 0 && isRecord(runtimeEntries[0])
      ? normalizeGatewayPort(runtimeEntries[0].port)
      : null;
    const port = normalizeGatewayPort(rt.port) ?? firstPort ?? configuredPort;
    return {
      host: formatWsHost(PAIRING_LOOPBACK_HOST, port),
      source: 'loopback',
      address: PAIRING_LOOPBACK_HOST,
      port,
      reachable: false,
      gatewayRunning: true,
      warning: 'loopback-only',
    };
  }

  const configuredAddress = gw.tailscaleEnabled === true ? addressLiteral(gw.tailscaleAddress) : null;
  if (configuredAddress !== null) {
    return {
      host: formatWsHost(configuredAddress, configuredPort),
      source: 'tailscale',
      address: configuredAddress,
      port: configuredPort,
      reachable: false,
      gatewayRunning: false,
      warning: 'gateway-not-running',
    };
  }
  return {
    host: formatWsHost(PAIRING_LOOPBACK_HOST, configuredPort),
    source: 'loopback',
    address: PAIRING_LOOPBACK_HOST,
    port: configuredPort,
    reachable: false,
    gatewayRunning: false,
    warning: 'gateway-not-running',
  };
}

/** Serialize the pairing payload exactly as it is encoded into the QR code. */
export function pairingPayloadText(payload: PairingPayload): string {
  return JSON.stringify({ v: PAIRING_VERSION, host: payload.host, token: payload.token, label: payload.label });
}

/** UTF-8 byte length of the serialized pairing payload. */
export function pairingPayloadBytes(payload: PairingPayload): number {
  return Buffer.byteLength(pairingPayloadText(payload), 'utf8');
}

/**
 * Smallest QR version in 1..10 whose ECC-M byte-mode capacity fits `bytes`,
 * or null when the payload is too large for any supported version.
 */
export function qrVersionForByteLength(bytes: number): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  for (let version = 1; version <= QR_BYTE_CAPACITY_M.length; version++) {
    if (bytes <= (QR_BYTE_CAPACITY_M[version - 1] as number)) return version;
  }
  return null;
}

function parseResultInvalid(message: string): PairingParseResult {
  return { ok: false, message };
}

/**
 * Parse + validate pairing payload text (QR scan or clipboard fallback).
 * Host side mirrors the Android `PairingPayload` parser: strict JSON object,
 * `v === 1`, `host` must be a credential-free `ws://`/`wss://` URL following
 * the Tailscale/loopback cleartext rule, and a non-empty token without
 * whitespace/control characters.
 */
export function parsePairingPayload(raw: unknown): PairingParseResult {
  if (typeof raw !== 'string') return parseResultInvalid('配对内容必须是字符串');
  const text = raw.trim();
  if (text.length === 0) return parseResultInvalid('配对内容为空');
  if (Buffer.byteLength(text, 'utf8') > PAIRING_TEXT_MAX_BYTES) return parseResultInvalid('配对内容过长');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return parseResultInvalid('配对内容不是合法 JSON');
  }
  if (!isRecord(value)) return parseResultInvalid('配对内容必须是 JSON 对象');
  if (value.v !== PAIRING_VERSION) return parseResultInvalid('仅支持 v: 1 的配对内容');
  if (typeof value.host !== 'string' || value.host.length === 0 || value.host.length > 512) {
    return parseResultInvalid('配对内容缺少合法的 host');
  }
  if (typeof value.token !== 'string' || value.token.length === 0 || value.token.length > 512) {
    return parseResultInvalid('配对内容缺少访问令牌');
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(value.token)) {
    return parseResultInvalid('访问令牌不能包含空白或控制字符');
  }
  if (value.label !== undefined && typeof value.label !== 'string') {
    return parseResultInvalid('label 必须是字符串');
  }
  const label = typeof value.label === 'string' ? value.label : '';
  if (Array.from(label).length > 128) return parseResultInvalid('label 过长');

  const hostResult = validatePairingHost(value.host);
  if (!hostResult.ok) return hostResult;
  return {
    ok: true,
    payload: { v: PAIRING_VERSION, host: hostResult.host, token: value.token, label },
  };
}

function validatePairingHost(rawHost: string): { ok: true; host: string } | { ok: false; message: string } {
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) {
    return { ok: false, message: 'host 不能包含空白或控制字符' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, message: 'host 不是合法的 ws:// 或 wss:// 地址' };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, message: 'host 仅支持 ws:// 或 wss:// 地址' };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, message: 'host 不能包含用户名或密码' };
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, message: 'host 不能带查询参数或片段' };
  }
  const path = url.pathname;
  if (path !== '/' && path !== '' && path !== '/audio') {
    return { ok: false, message: 'host 只能包含 /audio 路径' };
  }
  const bare = stripBrackets(url.hostname).toLowerCase();
  if (bare.length === 0) return { ok: false, message: 'host 缺少主机名' };
  if (url.protocol === 'ws:' && !isAllowedPairingCleartextHost(bare)) {
    return {
      ok: false,
      message: '明文 ws:// 仅允许 Tailscale 私网地址（100.64.0.0/10、fd7a:115c:a1e0::/48、*.ts.net）或本机回环',
    };
  }
  return { ok: true, host: trimmed };
}
