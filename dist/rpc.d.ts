/**
 * Control plane for the Client <-> Host RPC channel `/moss-concertante`.
 *
 * Registered by `src/index.ts` with `ctx.connection.rpc.handle('/moss-concertante',
 * handler)`. The Host passes `handler(endpoint, payload, signal, peer)`; every
 * endpoint is owner-only (`peer.principal.kind === 'owner'`) because this
 * channel drives real DSH sessions, credentials and gateway tokens. The
 * remote gateway (phone) is a separate, plugin-token-authenticated surface
 * and never uses this channel.
 *
 * Envelope: `{ok:true, value}` | `{ok:false, error:{code, message, details}}`.
 * Codes are prefixed `moss-concertante/`; the concrete endpoint names are the
 * members of `ControlEndpoint` in src/types.ts.
 */
import type { GlobalVoiceManager } from './manager.js';
import type { DirectToolCatalog } from './direct-tools/types.js';
import { type AudioTicketStore } from './gateway/audio-tickets.js';
export interface RpcFailure {
    readonly ok: false;
    readonly error: {
        readonly code: string;
        readonly message: string;
        readonly details: Record<string, unknown>;
    };
}
export interface RpcSuccess {
    readonly ok: true;
    readonly value: unknown;
}
export type RpcResult = RpcSuccess | RpcFailure;
/** Peer shape passed by DSH Host Connection RPC. */
export interface RpcPeerLike {
    readonly principal?: {
        readonly kind?: string;
    } | null;
}
export interface RpcHandler {
    (endpoint: string, payload: unknown, signal?: AbortSignal, peer?: RpcPeerLike): Promise<RpcResult>;
}
export interface MossVoice {
    readonly id: string;
    readonly name: string;
}
export interface FetchMossVoicesOptions {
    url: string;
    apiKey: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    limit?: number;
    offset?: number;
    after?: string;
}
export interface MossVoicesPage {
    data: MossVoice[];
    has_more: boolean;
    next_cursor: string | null;
}
/** Hard cap for the MOSS voices response body (bytes) so a hostile/broken endpoint cannot exhaust memory (L5). */
export declare const MAX_VOICES_RESPONSE_BYTES: number;
/**
 * Fetch one page of MOSS voices. The API key is only sent in the
 * Authorization header (never in the URL/query/logs) and is never echoed in
 * errors.
 */
export declare function fetchMossVoices(options: FetchMossVoicesOptions): Promise<MossVoicesPage>;
/** Official MOSS speech-synthesis endpoint used ONLY by the settings-page preview. */
export declare const MOSS_SPEECH_URL = "https://api.mosi.cn/v1/audio/speech";
/** Preferred preview model (stable ID); the fallback is retried once when a voice/model is rejected. */
export declare const MOSS_PREVIEW_MODEL = "moss-tts-2.0-flash-preview";
export declare const MOSS_PREVIEW_FALLBACK_MODEL = "moss-tts-1.0-pro";
/** Default short Chinese preview sentence when the client does not send `text`. */
export declare const DEFAULT_VOICE_PREVIEW_TEXT = "\u4F60\u597D\uFF0C\u6211\u662F\u4F60\u7684\u8BED\u97F3\u52A9\u7406\uFF0C\u5F88\u9AD8\u5174\u8BA4\u8BC6\u4F60\uFF01";
export declare const VOICE_PREVIEW_MAX_TEXT_CHARS = 100;
export declare const VOICE_PREVIEW_MAX_VOICE_ID_CHARS = 128;
export declare const VOICE_PREVIEW_SAMPLE_RATE = 24000;
export declare const VOICE_PREVIEW_MIME_TYPE = "audio/mpeg";
/** Hard cap on one synthesized preview (200 KiB); a short mp3 sentence is far below it. */
export declare const MAX_VOICE_PREVIEW_AUDIO_BYTES: number;
/** Default deadline for one preview RPC (both model attempts included). */
export declare const VOICE_PREVIEW_TIMEOUT_MS = 15000;
/** How long a successful preview is cached per (voiceId, text) to avoid duplicate billing. */
export declare const VOICE_PREVIEW_CACHE_TTL_MS: number;
/** Upper bound on cached previews kept in memory (oldest insertion evicted first). */
export declare const VOICE_PREVIEW_MAX_CACHE_ENTRIES = 64;
export interface MossVoicePreview {
    readonly audioBase64: string;
    readonly mimeType: string;
    readonly sampleRate: number;
    /** Which TTS model actually produced the returned audio. */
    readonly model: string;
}
export interface MossVoicePreviewResult extends MossVoicePreview {
    /** True when the audio came from the in-memory 5-minute cache (no upstream call, no charge). */
    readonly cached: boolean;
}
export interface NormalizedVoicePreviewInput {
    readonly voiceId: string;
    readonly text: string;
}
/**
 * Validate `voices.preview` inputs. `voiceId` is required (non-empty, <=128
 * chars, no control characters); `text` is optional (defaults to the short
 * Chinese sentence), trimmed and limited to 100 characters (code points).
 */
export declare function normalizeVoicePreviewInput(voiceIdRaw: unknown, textRaw?: unknown): NormalizedVoicePreviewInput;
export interface FetchMossVoicePreviewOptions {
    /** Override the speech endpoint (tests); defaults to MOSS_SPEECH_URL. */
    url?: string;
    apiKey: string;
    voiceId: string;
    text?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    sampleRate?: number;
    maxBytes?: number;
    /** Ordered model candidates; defaults to [moss-tts-2.0-flash-preview, moss-tts-1.0-pro]. */
    models?: readonly string[];
}
/**
 * Synthesize one short preview through MOSS TTS and return the audio as
 * base64. Tries `moss-tts-2.0-flash-preview` first and retries ONCE with
 * `moss-tts-1.0-pro` when the first model rejects the voice (or the model
 * itself). Failures surface as stable codes: `invalid-moss-key`,
 * `voice-unavailable`, `tts-failed`, `timeout` (plus `cancelled` when the
 * caller aborts and `bad-request` for invalid inputs).
 */
export declare function fetchMossVoicePreview(options: FetchMossVoicePreviewOptions): Promise<MossVoicePreview>;
/**
 * One transcript line cached for the overlay's live captions. Turn-keyed user
 * captions (drafts and confirmed text) are coalesced in place by
 * `(role:'user', turn)`: the newest text/revision replaces the previous row
 * instead of stacking versions. Assistant lines keep their `runId`+`at`
 * coalescing and legacy lines keep append semantics.
 */
export interface RecentTranscriptEntry {
    readonly role: string;
    readonly text: string;
    readonly at: number;
    /** Canonical user-input turn string when the Host line carried one (optional). */
    readonly turn?: string;
    /** Revision of the turn-keyed text; drafts carry 0, confirmed/revised bump it. */
    readonly revision?: number;
}
export interface ControlPlaneOptions {
    /** Ticket store shared with the gateway (defaults to the process-wide one). */
    audioTickets?: AudioTicketStore;
    /** How many transcript lines the in-memory ring buffer keeps (default 50). */
    transcriptLimit?: number;
    /**
     * Injected provider for `directTools.catalog`. The RPC itself never executes
     * a tool for MOSS; the Host provider builds the catalog (unscoped tool list
     * when disabled, dedicated Agent + on-demand loaders when enabled). When no
     * provider is injected the endpoint answers with `listerReady:false`.
     */
    directToolsCatalog?: () => Promise<DirectToolCatalog>;
}
/** Default size of the in-memory recent-transcript ring buffer. */
export declare const RECENT_TRANSCRIPT_LIMIT = 50;
/** Hard per-entry text cap kept in the recent-transcript ring buffer (L4). */
export declare const RECENT_TRANSCRIPT_MAX_TEXT_CHARS = 4096;
export declare class ControlPlane {
    private readonly manager;
    private readonly audioTickets;
    private readonly transcriptLimit;
    /** Stable token-admin adapter so concurrent auto-token rounds share one single-flight key (L3). */
    private readonly tokenAdmin;
    /** Injected read-only catalog provider; undefined until the Host wires one. */
    private readonly directToolsCatalog;
    /** Newest-last, bounded in-memory tail of `manager.onTranscript` lines. */
    private readonly recentTranscript;
    /** Parallel to `recentTranscript`: internal `runId` used only to coalesce versions of one reply. */
    private readonly recentTranscriptRunIds;
    /**
     * Internal call id of the lines currently held in `recentTranscript`.
     * Captions belong to one call: a line whose `callId` differs from this one
     * clears the whole ring before being recorded (defence in depth for a
     * missed/out-of-order state notification).
     */
    private recentTranscriptCallId;
    private readonly disposeTranscript;
    private readonly disposeState;
    constructor(manager: GlobalVoiceManager, options?: ControlPlaneOptions);
    /** Stop recording transcript lines (the manager also clears listeners on dispose). */
    dispose(): void;
    /**
     * Drop every cached caption. Called on call-boundary state transitions and
     * whenever an internal TranscriptEvent carries a different callId.
     */
    resetTranscripts(): void;
    /** Snapshot of the recent captions (oldest first). */
    getRecentTranscript(): RecentTranscriptEntry[];
    private recordTranscript;
    handle(endpoint: string, payload: unknown, signal?: AbortSignal, peer?: RpcPeerLike): Promise<RpcResult>;
}
