/**
 * Dependency-injection ports for the remote gateway (src/gateway).
 *
 * The gateway never imports the manager implementation, the MOSS connection,
 * or DSH itself. It only knows this narrow host port (implemented by the
 * manager), the token subset of the plugin store, and an optional logger.
 * That keeps the network surface reviewable and unit-testable with a fake.
 */
import type { GatewayTokenRecord } from '../store.js';
import type { CallState, InteractionRequest } from '../types.js';
import type { CredentialRequestNotice } from '../credentials/tools.js';
import type { VoiceActivityEvent } from '../voice-activity.js';
/** One downstream PCM16 audio chunk emitted by the host for remote playback. */
export interface AudioOutChunk {
    /** Raw PCM16 little-endian mono samples at `sampleRate` (not base64). */
    readonly data: Buffer;
    /** Playback sample rate in Hz (MOSS output: 16000 | 24000 | 48000). */
    readonly sampleRate: number;
    /** Stable id of this chunk inside the run; echoed back in `played` receipts. */
    readonly chunkId: string;
    /** Run (assistant audio response) this chunk belongs to. */
    readonly runId: string;
    /** Turn this chunk belongs to; echoed back in `played` receipts. */
    readonly turnId: string;
    /**
     * True ONLY for the final chunk of the whole run, emitted at a true run
     * terminal (H-1). `response.audio.done` segment ends carry `last:false`. The
     * gateway emits `audioEnd` right after a `last:true` chunk.
     */
    readonly last: boolean;
}
/** Per-notification metadata for `state` broadcasts/frames (all optional for older hosts). */
export interface HostStateInfo {
    /** Monotonic call generation (M-3), echoed in `state` frames. */
    readonly callEpoch?: number;
    readonly callId?: string | null;
    /** True while the state is a recoverable in-progress condition (M-2). */
    readonly recoverable?: boolean;
}
/** Live call status snapshot read by the gateway (optional host hook, superset of getCallState). */
export interface HostCallStatus {
    readonly state: CallState;
    readonly callId?: string | null;
    readonly callEpoch?: number;
    readonly recoverable?: boolean;
}
/**
 * One transcript line (user or assistant) from the host. `turn`/`revision` are
 * optional: turn-keyed user captions replace the same `(role, turn)` entry in
 * the gateway replay buffer and on clients, while lines without a turn keep
 * the historical append/draft-coalescing behavior. `final`/`runId` are
 * internal listener metadata and are never sent on the wire.
 */
export interface TranscriptLine {
    readonly role: string;
    readonly text: string;
    readonly at: number;
    /** Canonical MOSS user-input turn string, e.g. "1"; replaces the same (role, turn) entry. */
    readonly turn?: string;
    readonly revision?: number;
    readonly final?: boolean;
    readonly runId?: string;
}
/**
 * Result of handing one validated uplink PCM16 frame to the Host. Returning
 * `{accepted:false, reason}` is a normal muted/not-attached/drop outcome, not
 * a transport exception. A legacy host returning `void` is counted as
 * `hostResultUnknown` (never as delivered).
 */
export interface AudioUplinkResult {
    readonly accepted: boolean;
    readonly reason?: string;
}
/** Inbound uplink reject categories (all cumulative per call/connection). */
export interface GatewayUplinkRejected {
    seqNonInt: number;
    seqNotIncreasing: number;
    badBase64: number;
    invalidLength: number;
    empty: number;
    oversized: number;
    tokenCheckError: number;
    closedOrDisposed: number;
}
/** Sequence gaps seen on accepted frames (`seq > prevSeq + 1`). */
export interface GatewayUplinkGaps {
    gapsCount: number;
    missingFrames: number;
    maxGap: number;
    lastGapAt: number | null;
}
/** Host-side outcome of `host.sendAudioUp()` (accepted is NOT "delivered to MOSS"). */
export interface GatewayUplinkHostResults {
    /** `sendAudioUp` returned true or `{accepted:true}`. */
    accepted: number;
    /** `sendAudioUp` returned false or `{accepted:false, reason}`. */
    rejected: number;
    /** Rejections by manager/connection reason (e.g. muted, noConnection, connectionReturnedFalse). */
    rejectedByReason: Record<string, number>;
    /** `sendAudioUp` threw. */
    threw: number;
    /** Legacy host returned undefined/void: no acceptance evidence. */
    unknown: number;
}
export interface GatewayUplinkCounters {
    received: number;
    accepted: number;
    forwardedToHost: number;
    /** Gateway-validated frames dropped because this connection was muted (per-connection mute). */
    droppedByMute: number;
    /**
     * Gateway-validated frames dropped because another connection was selected
     * as the single audio source feeding MOSS (source arbitration), including
     * frames tentatively counted while waiting in the bounded real-audio pre-roll
     * (H1/H2 hand-off moves them to forwardedToHost).
     */
    droppedByArbitration: number;
    /** Accepted PCM16 payload bytes (not base64 characters). */
    bytes: number;
    rejected: GatewayUplinkRejected;
    gaps: GatewayUplinkGaps;
    host: GatewayUplinkHostResults;
}
export interface GatewayUplinkConnectionDiagnostics {
    readonly id: number;
    readonly remote: string;
    readonly auth: 'token' | 'ticket';
    readonly open: boolean;
    readonly openedAt: number;
    readonly closedAt?: number;
    readonly lastSeq: number | null;
    readonly counters: GatewayUplinkCounters;
    /** Effective uplink mute for this connection (global mute layer OR explicit per-connection mute). */
    readonly muted: boolean;
    /** This connection's own explicit mute (WS `mute` frame); unaffected by global mute/unmute. */
    readonly explicitMuted?: boolean;
    /** True when this connection had voice-energy audio within the voice hold window. */
    readonly voiceActive: boolean;
    /** Wall-clock ms of the last voice-energy frame accepted from this connection (null = never). */
    readonly lastVoiceAt: number | null;
    /** Wall-clock ms at which the current speech burst started (null = never / expired). */
    readonly voiceOnsetAt?: number | null;
    /** RMS of the most recently analysed unmuted frame (full-scale PCM16; null = none yet). */
    readonly lastRms?: number | null;
    /** Adaptive per-connection room-noise floor estimate (RMS of PCM16 samples). */
    readonly noiseFloorRms?: number;
    /** Smoothed RMS of recent voice-energy frames (diagnostics + relative-energy arbitration). */
    readonly speechRms?: number | null;
    /** Number of frames classified as voice in the current call. */
    readonly voiceFrames?: number;
    /** Number of frames classified as noise in the current call (voiceFrames + this = analysed frames). */
    readonly classifiedAsNoiseFrames?: number;
    /** Wall-clock ms of the last non-voice frame that updated the noise-floor EMA (null = never). */
    readonly noiseFloorUpdatedAt?: number | null;
    /** Effective RMS threshold applied to the latest frame: max(36, noiseFloorRms * 1.6). */
    readonly voiceThresholdRms?: number | null;
    /** Standard deviation of the recent per-frame RMS window (RMS units). */
    readonly rmsStdDev?: number;
    /** stddev / mean of the recent per-frame RMS window; low values mark stationary noise. */
    readonly rmsCoefficientOfVariation?: number;
    /** Peak / RMS of the latest frame (numeric only; 1 = constant envelope). */
    readonly crestFactor?: number;
    /** Number of frames currently contributing to rmsStdDev / rmsCoefficientOfVariation (≤52; ≥1 s at 20 ms frames). */
    readonly rmsHistoryFrames?: number;
    /** Classification of the latest analysed frame. */
    readonly lastVoiceClass?: 'voice' | 'noise' | 'none';
    /** Why the latest frame was noise (none when it was voice or had no analysed frame). */
    readonly lastNoiseReason?: 'none' | 'belowAbsolute' | 'belowFloor' | 'steadySignal' | 'stationary';
    /**
     * fix-voice-detect-2: true while the whole recent RMS window (≤52 frames,
     * span ≥1 s) is stationary (CV < 0.06) and not high-confidence loud input.
     * Recoverable: cleared as soon as CV rises to ≥0.10. Never raises a threshold.
     */
    readonly steadySignal?: boolean;
    /** Wall-clock ms at which steadySignal became true (null while false). */
    readonly steadySignalSince?: number | null;
    /**
     * True once the connection produced real voice evidence with dynamics
     * (or sparse / high-confidence loud voice). False while its only voice
     * evidence came from the dense stationary warm-up window.
     */
    readonly dynamicSpeechEver?: boolean;
    /**
     * D: true while this connection is forwarding-selected only as a steady
     * warm-up filler (not reported as `selected` / `selectedConnectionId`).
     * Keeps the Host stream continuous without claiming the uplink source.
     */
    readonly steadyHeld?: boolean;
    /** Opening voice summary: first <=2 s / <=60 analysed frames, numeric/timestamps only. */
    readonly voiceSummary?: GatewayVoiceSummaryDiagnostics;
    /** H2 confirmation: number of voice frames accumulated by the current challenge. */
    readonly challengeFrames?: number;
    /** H2 confirmation: true when the challenge has sustained enough real voice audio. */
    readonly challengeConfirmed?: boolean;
    /** True when this connection is the current arbitration winner feeding MOSS. */
    readonly selected: boolean;
    /** Frames dropped because this connection was not the selected source (mirrors counters.droppedByArbitration). */
    readonly notSelectedFrames: number;
    /** Frames dropped because this connection was muted (mirrors counters.droppedByMute). */
    readonly mutedFrames: number;
    /** Why a closed connection left the active set (closed / superseded / idle-timeout / slow-consumer). */
    readonly closeReason?: string;
}
/**
 * Client-safe uplink source summary carried in every tailored `state` frame
 * (`state.uplink`). Deliberately contains ONLY opaque connection ids and a
 * mode enum — never remote addresses, auth kinds, labels or device names.
 * A client compares `selectedConnectionId` with its own `connectionId` to
 * tell whether it is the current uplink source.
 */
export interface GatewayUplinkSelection {
    /** Connection id currently feeding MOSS, or null when no source is selected. */
    readonly selectedConnectionId: number | null;
    /** `none` (nothing unmuted), `single` (one unmuted connection passes straight through) or `arbitrated`. */
    readonly mode: 'none' | 'single' | 'arbitrated';
}
/** Opening voice summary for one connection (first <=2 s / <=60 analysed frames). */
export interface GatewayVoiceSummaryDiagnostics {
    /** Maximum summary wall-clock span from the first analysed frame (2000 ms). */
    readonly windowMs: number;
    /** Analysed frames included in the RMS statistics (≤60). */
    readonly frames: number;
    readonly rmsMin: number | null;
    readonly rmsMax: number | null;
    readonly rmsMean: number | null;
    readonly rmsCv: number | null;
    /** Wall-clock ms of the first analysed unmuted frame (null = none). */
    readonly firstFrameAt: number | null;
    /** Wall-clock ms of the first frame classified as voice (null = never). */
    readonly firstVoiceAt: number | null;
    /** Voice-classified frames among the frames included in the summary. */
    readonly voiceFrames: number;
    /** Wall-clock ms at which steadySignal was first set on this connection (null = never). */
    readonly steadyEverSetAt: number | null;
    /** Number of times steadySignal was set during this connection's current voice state. */
    readonly steadySetCount: number;
    /** Number of times steadySignal was cleared by a CV rebound. */
    readonly steadyClearCount: number;
    /** Whether any real dynamic/sparse/high-confidence voice evidence was seen. */
    readonly dynamicSpeechEver: boolean;
}
/** Why the gateway changed (or held) the uplink source. Enum only. */
export type GatewayArbitrationEventReason = 'initial' | 'challenger-confirmed' | 'steady-held' | 'single-auto' | 'released' | 'muted' | 'closed';
/**
 * One per-call arbitration decision. Numeric ids/counters/timestamps and
 * enums only: never audio content, device names or tokens.
 */
export interface GatewayArbitrationEvent {
    readonly at: number;
    /** Outgoing connection id (incumbent / previous source), null when none. */
    readonly from: number | null;
    /** Incoming connection id, null when the source became none / steady-held. */
    readonly to: number | null;
    readonly reason: GatewayArbitrationEventReason;
    /** Challenge evidence of the subject connection at the decision (0 when none). */
    readonly challengeFrames: number;
    readonly challengeAudioMs: number;
    /** Challenge mean RMS, else subject speechRms/lastRms; null when unavailable. */
    readonly meanRms: number | null;
    /** Incumbent's lastVoiceAt at the decision (null = never). */
    readonly incumbentLastVoiceAt: number | null;
    /** Whether the incumbent was steadySignal at the decision. */
    readonly incumbentSteady: boolean;
}
/** Source-arbitration summary for the current call. */
export interface GatewayArbitrationDiagnostics {
    /** Number of times selectedConnectionId changed to a connection (including the first selection). */
    readonly switchCount: number;
    /** Wall-clock ms of the most recent selection switch (null = never). */
    readonly lastSwitchAt: number | null;
    /** Connection id currently selected as the single MOSS audio source (null = none). */
    readonly selectedConnectionId: number | null;
    /** H1: `single` = one unmuted connection bypasses arbitration; `arbitrated` = >=2 unmuted. */
    readonly mode?: 'none' | 'single' | 'arbitrated';
    /** Number of effectively-unmuted open connections when the snapshot was taken. */
    readonly unmutedConnections?: number;
    /** The legacy global mute layer (mirrors manager/RPC `muted`). */
    readonly globalMuted?: boolean;
}
/**
 * Gateway uplink diagnostics snapshot. Top-level totals mirror the sum of all
 * counted connections for this call (reset when a new Host call enters
 * `connecting`); `connections` lists currently open sockets followed by the
 * most recently closed ones (bounded ring) for incident reconstruction.
 */
export interface GatewayUplinkDiagnostics extends GatewayUplinkCounters {
    readonly updatedAt: number;
    /** Current global mute layer (applies to current and future connections). */
    readonly globalMuted?: boolean;
    /** Full per-connection effective mute summary. Diagnostics only; WS state frames carry only `muted`. */
    readonly mutedConnections?: Record<string, boolean>;
    readonly connections: GatewayUplinkConnectionDiagnostics[];
    readonly arbitration: GatewayArbitrationDiagnostics;
    /** Bounded per-call ring (≤64) of recent source-arbitration decisions. */
    readonly arbitrationEvents?: GatewayArbitrationEvent[];
}
/** One connection's mute state for the Host/RPC mirror. */
export interface GatewayMuteConnectionState {
    readonly id: number;
    /** Effective state: global layer OR explicit per-connection mute. */
    readonly muted: boolean;
    /** Explicit WS-set mute of this connection. */
    readonly explicitMuted: boolean;
}
/**
 * H4 mute summary reported to the Host on connect/close/mute changes so RPC
 * state and the gateway share one source of truth.
 */
export interface GatewayMuteState {
    readonly globalMuted: boolean;
    readonly mutedConnections: Record<string, boolean>;
    readonly connections: GatewayMuteConnectionState[];
}
/** One answer to one question of a `question` interaction (DSH user-questions shape). */
export interface QuestionAnswer {
    readonly id: string;
    readonly selected: string[];
    readonly custom?: string;
}
/**
 * Answer submitted by a remote owner for a pending interaction.
 * Mirrors the DSH waterfall answer shapes restricted to what a remote may send:
 * approvals can only be explicitly allowed once or rejected.
 */
export type InteractionAnswer = {
    readonly kind: 'question';
    readonly answers: QuestionAnswer[];
} | {
    readonly kind: 'approval';
    readonly outcome?: 'allowed-once' | 'rejected';
    /** Intent approvals: remember the decision (mapped by the Host to intent.remember). */
    readonly remember?: boolean;
    /** Alternative fixed decision (`approve` | `reject` | `remember-approve` | `remember-reject`). */
    readonly decision?: string;
};
/**
 * Playback lifecycle report from a remote client.
 *
 * `played` means the client really finished playing that chunk (never merely
 * "received/enqueued"). `playedRun` means the whole run's audio was played.
 * `interrupted` carries how many milliseconds of audio were actually played
 * before the client flushed its queue for a user interrupt.
 */
export type PlaybackEvent = {
    readonly kind: 'played';
    readonly runId: string;
    readonly turnId: string;
    readonly chunkId: string;
} | {
    readonly kind: 'playedRun';
    readonly runId: string;
    readonly turnId?: string;
} | {
    readonly kind: 'interrupted';
    readonly playedMs: number;
    readonly runId?: string;
    readonly turnId?: string;
};
/**
 * Token verification subset of the plugin store. `verifyToken` must check the
 * plaintext in constant time against non-revoked records and resolve to
 * `undefined` for missing/revoked/expired/consumed tokens (see src/store.ts).
 *
 * Token kinds: `'pairing'` tokens are short-lived QR pairing credentials that
 * are accepted ONLY by `POST /pairing/redeem`; `'device'` tokens (and legacy
 * records without `kind`) authenticate every other HTTP endpoint and the
 * `/audio` WebSocket. `redeemPairingToken` is optional so simple test fakes
 * that only verify device tokens keep working.
 */
export type PairingRedeemFailureCode = 'invalid-token' | 'already-consumed' | 'expired' | 'revoked' | 'not-pairing-token';
/** Result of a successful pairing-token exchange (device plaintext returned once). */
export interface PairingRedeemOutcome {
    readonly token: string;
    readonly record: GatewayTokenRecord;
}
export interface TokenPort {
    verifyToken(token: string): Promise<GatewayTokenRecord | undefined>;
    /**
     * Optional: exchange a valid, unexpired, unconsumed pairing token for a new
     * long-lived device token (same label, new id, `kind:'device'`, no
     * `expiresAt`), consuming the pairing record atomically. On refusal the
     * returned promise rejects with an Error carrying a `code` property from
     * {@link PairingRedeemFailureCode} (the gateway duck-types `code`).
     */
    redeemPairingToken?(pairingToken: string, options?: {
        label?: string;
    }): Promise<PairingRedeemOutcome>;
    /**
     * Monotonic counter bumped by the store whenever a token is revoked or
     * removed. When present the gateway compares it on every inbound frame and
     * only performs a full (hashing) `verifyToken` when the epoch changed (or
     * the periodic re-check interval elapsed) instead of hashing every audio
     * frame. Optional so simple test fakes keep working.
     */
    readonly revocationEpoch?: number;
    /**
     * Immediate revocation notice: the listener receives the revoked token's
     * sha256 hash so established WebSockets bound to that token can be closed
     * right away. Optional.
     */
    onTokenRevoked?(listener: (tokenHash: string) => void): (() => void) | void;
}
/** Optional logger; never receives tokens, credential values, or audio bytes. */
export interface GatewayLogger {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
    error?(message: string, meta?: Record<string, unknown>): void;
}
/**
 * Host side of the remote gateway (implemented by the manager).
 *
 * Subscription methods return a disposer; the gateway calls every disposer on
 * dispose. Callbacks may be invoked from timers / MOSS events at any time, so
 * the gateway wraps every call in try/catch and never lets a host exception
 * break the HTTP/WS server.
 */
export interface GatewayHostPort {
    /** Current call lifecycle state, used for HTTP /state and WS connect snapshots. */
    getCallState(): CallState;
    /**
     * Forward one validated upstream PCM16 frame (16 kHz mono, ≤1024 bytes) to
     * MOSS. Returns false or `{accepted:false, reason}` when muted/disposed/not
     * attached or the connection shed/refused the frame; true or
     * `{accepted:true}` only means the connection accepted the send attempt, not
     * that MOSS received it. Legacy hosts may still return void.
     */
    sendAudioUp(pcm16: Buffer): boolean | AudioUplinkResult | void;
    /** Subscribe to downstream audio chunks; returns a disposer. */
    onAudioOut(cb: (chunk: AudioOutChunk) => void): () => void;
    /** Subscribe to finalized transcript lines; returns a disposer. */
    onTranscript(cb: (line: TranscriptLine) => void): () => void;
    /**
     * Subscribe to call state changes; returns a disposer. The optional second
     * argument carries generation/recoverable metadata (M-2/M-3).
     */
    onStateChange(cb: (state: CallState, info?: HostStateInfo) => void): () => void;
    /**
     * Optional: live call status (state + callEpoch + callId + recoverable).
     * When absent the gateway falls back to `getCallState()`.
     */
    getCallStatus?(): HostCallStatus;
    /** User interrupt from a remote client: stop playback / barge in. */
    interrupt(): void;
    /**
     * Remote GLOBAL mute layer toggle. `true` = the legacy global layer is muted
     * for every current and future connection. It is independent of each
     * connection's explicit WS mute; unmuting globally never clears an explicit
     * per-connection mute. The gateway calls this only for the explicit HTTP
     * `/control/mute` entry (and legacy hosts); WS `mute` frames never reach it.
     * Implementations must not gate `sendAudioUp` on this flag; effective mute
     * is enforced by the gateway before a frame is forwarded.
     */
    mute(muted: boolean): void;
    /**
     * Optional: the gateway registers a handler for host-initiated GLOBAL mute
     * layer commands (RPC `call.mute`). The manager invokes it with `true/false`
     * to set/clear the global layer; the gateway re-broadcasts targeted `state`
     * frames through its normal host-state-change path. Registered during
     * `start()` (the manager immediately syncs its current flag, so a mute set
     * before gateway start is inherited) and cleared (`null`) on dispose.
     * Per-connection WebSocket mute never goes through this hook.
     */
    setConnectionMuteHandler?(handler: ((muted: boolean) => void) | null): void;
    /**
     * Optional: the gateway reports its mute summary (global layer + per-connection
     * effective/explicit states) after connect/close/mute changes so RPC state can
     * mirror the gateway without exposing the full map to every WS client.
     */
    reportGatewayMuteState?(state: GatewayMuteState): void;
    /**
     * Optional: start (or join) the single host-wide MOSS call for a remote
     * client (`POST /control/call.start`). Must be idempotent: while a call is
     * connecting/attached/paused/reconnecting it resolves with the existing
     * snapshot instead of opening a second MOSS session. `GlobalVoiceManager`
     * already implements this signature. When absent the gateway answers 501.
     */
    startCall?(options?: {
        sessionId?: string;
    }): Promise<unknown>;
    /**
     * Optional: stop the host-wide MOSS call. ONLY invoked by an explicit
     * `POST /control/call.stop` with `{stopHost: true}`; a client hanging up its
     * own audio never reaches this hook. `GlobalVoiceManager.stopCall` matches.
     */
    stopCall?(options?: {
        expectedEpoch?: number;
    }): Promise<unknown>;
    /** Interactions currently waiting for an owner answer (snapshot for reconnect). */
    pendingInteractions(): InteractionRequest[];
    /**
     * Submit an owner answer. Returns true only when the request was still
     * pending and the answer was accepted; late/duplicate/invalid answers must
     * return false and must not settle anything.
     */
    answerInteraction(requestId: string, answer: InteractionAnswer): boolean;
    /**
     * Save a user credential. `allowBackendModelRead` is passed through only when
     * the client supplied it. The returned value is ignored by the gateway and
     * never echoed to any client. Rejections may carry a `code`/`message` error.
     */
    setCredential(ref: string, value: string, allowBackendModelRead?: boolean): Promise<unknown>;
    /** Notify that an interaction is no longer pending (phone or PC answered). */
    onInteractionResolved(cb: (requestId: string) => void): () => void;
    /** Notify that a new interaction must be pushed to remote clients. */
    onInteractionNew(cb: (req: InteractionRequest) => void): () => void;
    /**
     * Optional playback receipt hook (the manager may ignore it). Receives
     * `played`, `playedRun`, and `interrupted` reports from remote clients so the
     * host can account for real playback progress. Playback receipts never
     * change interaction answers and never approve anything.
     */
    onPlaybackEvent?(event: PlaybackEvent): void;
    /**
     * Optional: credential-entry reminders currently waiting for the owner
     * (`manager.pendingCredentialRequests()`). Used for the reconnect snapshot
     * and for detecting reminders cleared on another surface.
     */
    pendingCredentialRequests?(): CredentialRequestNotice[];
    /**
     * Optional: subscribe to new/updated "please enter credential <ref>"
     * reminders (`manager.onCredentialRequest`). The gateway broadcasts them as
     * `{type:'credential-request', request}` frames. Never carries a value.
     */
    onCredentialRequest?(cb: (notice: CredentialRequestNotice) => void): () => void;
    /**
     * Optional: latest gateway uplink diagnostics snapshot. The manager stores
     * it and persists a per-call summary (throttled while the call is live,
     * finalized at teardown) so incident evidence survives when DSH does not
     * persist logs. M8: written to the per-call diagnostics file
     * (diagnostics/<callId>.json), not inline in calls.json. Never contains
     * audio, transcript text or tokens.
     */
    reportGatewayUplinkDiagnostics?(summary: GatewayUplinkDiagnostics): void;
    /**
     * Optional (H7): latest sanitized Android `client-diagnostics` report
     * (`schema:'moss-concertante/client-diagnostics/v1'`; cumulative per client
     * session — the newest frame replaces the previous one wholesale, never
     * summed). N1: the gateway validates each known counter field
     * independently — one invalid/out-of-range field is dropped on its own and
     * the rest of the frame is still reported (a legacy negative
     * `capture.lastRebuildGapMs` overlap such as -25 is accepted within
     * -60000..∞; updated clients report the real positive gap there and put
     * the non-negative overlap duration in `capture.lastRebuildOverlapMs`).
     * The manager keeps it as the `clientDiagnostics` segment of the per-call
     * diagnostics file so capture-side silence holes (overrun/padding counters)
     * can be distinguished from frames that never reached the gateway. Never
     * contains audio, transcript text, tokens or device names.
     */
    reportClientDiagnostics?(report: Record<string, unknown>): void;
    /**
     * Optional (voice-status contract v1): subscribe to the read-only voice
     * activity stream; returns a disposer. Events are delivered synchronously and
     * must never be awaited or turned into blocking socket writes by the
     * observer. `GlobalVoiceManager` implements this verbatim; hosts without it
     * keep every existing endpoint and make gateway `GET /events` answer 501.
     */
    onVoiceActivity?(cb: (event: VoiceActivityEvent) => void): () => void;
    /**
     * Optional (voice-status contract v1): current authoritative read-only
     * snapshot for gateway `GET /events` (first frame and overflow resync).
     */
    getVoiceActivitySnapshot?(): VoiceActivityEvent;
}
