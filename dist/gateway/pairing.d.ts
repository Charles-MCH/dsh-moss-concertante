import type { GatewayRuntimeInfo } from './runtime.js';
/** Current pairing payload schema version. */
export declare const PAIRING_VERSION: 1;
/** Loopback address used when no Tailscale listener is bound. */
export declare const PAIRING_LOOPBACK_HOST = "127.0.0.1";
/** Default gateway port (mirrors GATEWAY_DEFAULTS.port without importing server.ts). */
export declare const PAIRING_DEFAULT_PORT = 17862;
/** Longest accepted custom pairing label (Unicode code points). */
export declare const PAIRING_LABEL_MAX_CHARS = 64;
/** Highest QR version the client encoder generates (see client/qrcode.ts). */
export declare const PAIRING_QR_MAX_VERSION = 10;
/**
 * Byte-mode character capacities for QR versions 1..10 at ECC level M,
 * including the 4 mode bits and the 8-bit (v1..9) / 16-bit (v10) count field.
 * Version 10-M therefore carries at most 213 UTF-8 bytes in byte mode.
 */
export declare const QR_BYTE_CAPACITY_M: readonly number[];
/** Maximum UTF-8 payload bytes a pairing QR code can carry. */
export declare const PAIRING_MAX_PAYLOAD_BYTES = 213;
/** Hard cap on a scanned/pasted pairing text (bytes) before JSON parsing. */
export declare const PAIRING_TEXT_MAX_BYTES = 4096;
/** Default lifetime of a token minted by `pairing.qrcode`: 15 minutes (H-2). */
export declare const PAIRING_TOKEN_TTL_MS: number;
/** Shortest accepted pairing-token lifetime (1 minute). */
export declare const PAIRING_TOKEN_TTL_MIN_MS = 60000;
/** Longest accepted pairing-token lifetime (24 hours). */
export declare const PAIRING_TOKEN_TTL_MAX_MS: number;
/** HTTP path the phone calls right after scanning to exchange the pairing token. */
export declare const PAIRING_REDEEM_PATH = "/pairing/redeem";
/** Owner-facing hint returned by `pairing.qrcode` (and shown near the QR code). */
export declare const PAIRING_REDEEM_HINT = "\u626B\u7801\u540E\u624B\u673A\u5C06\u81EA\u52A8\u5151\u6362\u4E3A\u8BBE\u5907\u4EE4\u724C";
/**
 * Resolve the optional `ttlMs` of a `pairing.qrcode` request. Missing/null
 * uses {@link PAIRING_TOKEN_TTL_MS}; anything else must be an integer in
 * [PAIRING_TOKEN_TTL_MIN_MS, PAIRING_TOKEN_TTL_MAX_MS] or null is returned
 * (the caller rejects it with bad-request; oversized TTLs are never silently
 * clamped into something that looks valid).
 */
export declare function normalizePairingTokenTtlMs(raw: unknown): number | null;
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
export type PairingParseResult = {
    readonly ok: true;
    readonly payload: PairingPayload;
} | {
    readonly ok: false;
    readonly message: string;
};
/** Accepts only 1..65535 integers; everything else yields null. */
export declare function normalizeGatewayPort(raw: unknown): number | null;
/**
 * Default label for a pairing-created token: `pairing-YYYY-MM-DD` (UTC date).
 * Re-generated on every pairing click, so a fresh token is always minted.
 */
export declare function defaultPairingLabel(now?: Date): string;
/**
 * Normalize a configured/observed address to a bare host literal (no scheme,
 * brackets, port, zone or path), or null when it is not a plausible host.
 */
export declare function addressLiteral(raw: unknown): string | null;
/** `ws://<literal>:<port>` with IPv6 literals bracketed. */
export declare function formatWsHost(address: string, port: number): string;
/** Cleartext ws:// is only allowed to Tailscale private ranges or loopback (mirrors the Android HostAddress rule). */
export declare function isAllowedPairingCleartextHost(bareHost: string): boolean;
/**
 * Pick the host a phone should use for pairing.
 *
 * Running gateway: prefer a bound non-loopback listener (the explicit Tailscale
 * listener); otherwise report loopback with `loopback-only`.
 * Stopped gateway: fall back to the saved settings (Tailscale address only when
 * explicitly enabled + configured, else loopback) and report
 * `gateway-not-running` because nothing is listening yet.
 */
export declare function selectPairingHost(runtime: GatewayRuntimeInfo | null | undefined, settings: PairingGatewaySettings | null | undefined): PairingHostInfo;
/** Serialize the pairing payload exactly as it is encoded into the QR code. */
export declare function pairingPayloadText(payload: PairingPayload): string;
/** UTF-8 byte length of the serialized pairing payload. */
export declare function pairingPayloadBytes(payload: PairingPayload): number;
/**
 * Smallest QR version in 1..10 whose ECC-M byte-mode capacity fits `bytes`,
 * or null when the payload is too large for any supported version.
 */
export declare function qrVersionForByteLength(bytes: number): number | null;
/**
 * Parse + validate pairing payload text (QR scan or clipboard fallback).
 * Host side mirrors the Android `PairingPayload` parser: strict JSON object,
 * `v === 1`, `host` must be a credential-free `ws://`/`wss://` URL following
 * the Tailscale/loopback cleartext rule, and a non-empty token without
 * whitespace/control characters.
 */
export declare function parsePairingPayload(raw: unknown): PairingParseResult;
