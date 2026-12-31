/**
 * Remote gateway barrel: plugin-token-protected HTTP + WebSocket surface for
 * the Android client / desktop fallback browser entry. See docs/client-protocol.md.
 */
export { RemoteGateway, GATEWAY_DEFAULTS, AudioTicketStore, defaultAudioTicketStore, issueAudioTicket, AUDIO_TICKET_TTL_MS } from './server.js';
export { detectTailscaleCandidates, isTailscaleIpv4, isTailscaleIpv6 } from './tailscale.js';
export { ensureActiveToken, ensureFirstRunToken, hasActiveGatewayToken } from './auto-token.js';
export { clearGatewayRuntime, getGatewayRuntime, hasPendingAutoToken, peekPendingAutoToken, setGatewayRuntime, setPendingAutoToken, takePendingAutoToken } from './runtime.js';
export { PAIRING_LABEL_MAX_CHARS, PAIRING_MAX_PAYLOAD_BYTES, PAIRING_QR_MAX_VERSION, PAIRING_REDEEM_HINT, PAIRING_REDEEM_PATH, PAIRING_VERSION, QR_BYTE_CAPACITY_M, defaultPairingLabel, formatWsHost, parsePairingPayload, pairingPayloadBytes, pairingPayloadText, qrVersionForByteLength, selectPairingHost, } from './pairing.js';
//# sourceMappingURL=index.js.map