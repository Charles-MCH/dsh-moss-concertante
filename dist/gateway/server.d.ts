import type { GatewayHostPort, GatewayLogger, GatewayUplinkDiagnostics, TokenPort } from './ports.js';
/** Defaults for gateway tuning. Only `port` is part of PluginSettings.gateway. */
export declare const GATEWAY_DEFAULTS: {
    readonly port: 17862;
    /** ws.bufferedAmount high-water mark above which pending audio is shed. */
    readonly audioBackpressureBytes: number;
    /** Maximum number of unsent audio chunks kept per connection while congested. */
    readonly maxQueuedAudioChunks: 64;
    /** Maximum number of unsent audioEnd frames kept per connection while congested. */
    readonly maxQueuedAudioEndFrames: 32;
    /** Maximum total bytes of queued downstream frames kept per connection. */
    readonly maxQueuedAudioBytes: number;
    /** ws.bufferedAmount high-water mark above which droppable control frames are shed. */
    readonly controlBackpressureBytes: number;
    /** Hard per-connection outbound buffer limit; above it the socket is closed as a slow consumer. */
    readonly maxOutboundBytesPerConnection: number;
    /** Short-lived token-verification cache TTL (only used with a revocation-aware store). */
    readonly tokenVerifyCacheMs: 5000;
    /** Failed auth attempts allowed per source address within the window before throttling. */
    readonly authFailureLimit: 30;
    /** Sliding window for counting auth failures per source address (ms). */
    readonly authFailureWindowMs: 10000;
    /** How long a source address is throttled after exceeding the failure budget (ms). */
    readonly authFailureCooldownMs: 10000;
    /** How often established sockets re-verify their token (ms). */
    readonly tokenRecheckIntervalMs: 30000;
    /** Token-authenticated socket with no inbound frame for this long is dead (ms). */
    readonly tokenIdleTimeoutMs: 45000;
    /** How often token liveness + stale-duplicate checks run (ms). */
    readonly tokenLivenessSweepMs: 2000;
    /**
     * M1: older same-token/same-address socket silent at least this long is dead
     * and retired when a newer one opens (ms). 5 s = 2.5x the 2 s
     * client-diagnostics heartbeat an idle/muted Android connection still sends
     * (plus its 10 s application ping), so a live socket that is merely quiet
     * never reaches this threshold.
     */
    readonly tokenSupersedeIdleMs: 5000;
    /**
     * M1/M2: a quiet older same-token socket below `tokenSupersedeIdleMs` is
     * probed with a WebSocket protocol ping; no pong within this timeout proves
     * the TCP path is half-open and retires it (ms). Bounds the reconnect overlap
     * window by ~this value instead of the heartbeat grace period. 0 disables
     * probing (only the silent threshold applies).
     */
    readonly tokenLivenessProbeTimeoutMs: 600;
    /** Minimum gap between per-message token re-checks on a connection (ms). */
    readonly inboundTokenCheckIntervalMs: 1000;
    /** Maximum accepted WebSocket message size (bytes). */
    readonly maxWsPayloadBytes: number;
    /** Body limits for HTTP POST requests (bytes). */
    readonly credentialsBodyLimitBytes: number;
    readonly bodyLimitBytes: number;
    /** How long dispose waits for WS close handshakes before terminating. */
    readonly disposeGraceMs: 250;
};
/** Tickets are valid for 60 seconds after issuance. */
export declare const AUDIO_TICKET_TTL_MS = 60000;
export interface AudioTicketGrant {
    /** Opaque high-entropy ticket (`mlga_` prefix + base64url). */
    readonly ticket: string;
    /** Epoch milliseconds after which the ticket is rejected. */
    readonly expiresAt: number;
    /** Total lifetime in milliseconds (always the configured TTL). */
    readonly ttlMs: number;
}
export type AudioTicketConsumeResult = {
    readonly ok: true;
    readonly expiresAt: number;
} | {
    readonly ok: false;
    readonly reason: 'not-loopback' | 'invalid' | 'expired';
};
export interface AudioTicketStoreOptions {
    /** Ticket lifetime in ms (default {@link AUDIO_TICKET_TTL_MS}); clamped to 1000..600000. */
    ttlMs?: number;
    /** Injectable clock for tests (default `Date.now`). */
    now?: () => number;
    /** Maximum number of pending tickets kept in memory (default 256). */
    maxPending?: number;
}
export declare class AudioTicketStore {
    private readonly entries;
    private readonly ttlMs;
    private readonly now;
    private readonly maxPending;
    constructor(options?: AudioTicketStoreOptions);
    /** Number of tickets currently held in memory (expired ones may still be counted until the next prune). */
    get size(): number;
    /** The lifetime applied to newly issued tickets. */
    get lifetimeMs(): number;
    /** Drop expired tickets. */
    prune(): void;
    /** Mint a new single-use ticket. */
    issue(): AudioTicketGrant;
    /**
     * Redeem a ticket. Only loopback peers may do so: a non-loopback attempt is
     * rejected WITHOUT consuming the ticket (a leaked ticket cannot be burned by
     * a remote peer). Any ticket presented by loopback is removed on the first
     * attempt, whether it was valid, already used, or expired.
     */
    consume(ticket: unknown, options: {
        loopback: boolean;
    }): AudioTicketConsumeResult;
    /** Forget every pending ticket (plugin unload / tests). */
    clear(): void;
}
/**
 * Process-wide default store shared by the RPC control plane (which mints
 * tickets through `audio.ticket`) and the gateway (which redeems them). A
 * dedicated instance can be injected in both places for tests.
 */
export declare const defaultAudioTicketStore: AudioTicketStore;
/** Mint a ticket from `store` (defaults to the process-wide store). */
export declare function issueAudioTicket(store?: AudioTicketStore): AudioTicketGrant;
export interface RemoteGatewayOptions {
    /** 0 picks an ephemeral loopback port and reuses it for the tailscale listener (tests). */
    port?: number;
    tailscaleEnabled?: boolean;
    /** Explicit non-wildcard IP literal (the machine's Tailscale IPv4/IPv6 address). */
    tailscaleAddress?: string;
    /**
     * Test-only escape hatch: when true, loopback addresses (127.0.0.0/8, ::1)
     * are accepted as `tailscaleAddress` so listener tests can bind an extra
     * local interface without a Tailscale network. Default false.
     */
    allowTestAddresses?: boolean;
    /** Optional remoteAddress allowlist (normalized IPv4 / IPv6 strings). Empty = allow all. */
    sourceAllowlist?: readonly string[];
    /**
     * Optional HTTP `Origin` allowlist (defence in depth for browser callers).
     * Empty/omitted disables the check. Requests without an Origin header
     * (native phone clients, curl, server-side callers) are always allowed.
     */
    allowedOrigins?: readonly string[];
    /** Token verification subset of the plugin store. */
    tokens: TokenPort;
    /**
     * Short-lived loopback audio ticket store shared with the RPC control plane
     * (`audio.ticket`). Defaults to the process-wide store used by the plugin
     * entry. Tests may inject a dedicated instance.
     */
    audioTickets?: AudioTicketStore;
    /** Host side implemented by the manager. */
    host: GatewayHostPort;
    logger?: GatewayLogger;
    audioBackpressureBytes?: number;
    maxQueuedAudioChunks?: number;
    maxQueuedAudioEndFrames?: number;
    maxQueuedAudioBytes?: number;
    controlBackpressureBytes?: number;
    maxOutboundBytesPerConnection?: number;
    tokenVerifyCacheMs?: number;
    authFailureLimit?: number;
    authFailureWindowMs?: number;
    authFailureCooldownMs?: number;
    tokenRecheckIntervalMs?: number;
    /**
     * Token-authenticated sockets with no inbound frame (audio, ping, mute,
     * receipts, diagnostics) for this long are considered dead and closed
     * (default 45000 ms; 0 disables). Ticket-authenticated loopback sockets are
     * exempt. Android sends a ping every 10 s even while muted.
     */
    tokenIdleTimeoutMs?: number;
    /** Sweep interval for the token liveness / stale-duplicate checks (default 2000 ms). */
    tokenLivenessSweepMs?: number;
    /**
     * Older token connection (same tokenHash AND same remote address) that has
     * been silent at least this long when a newer socket from that token opens
     * is retired gracefully (default 5000 ms = 2.5x the 2 s client-diagnostics
     * heartbeat an idle/muted Android connection still sends, so a live socket
     * that only sends heartbeats is never retired merely for being quiet; two
     * live devices sharing one token do not kick each other). 0 disables the
     * stale-duplicate cleanup.
     */
    tokenSupersedeIdleMs?: number;
    /**
     * When a newer same-token/same-address socket exists, an older one that is
     * quiet but below `tokenSupersedeIdleMs` is probed with a WebSocket protocol
     * ping; if no pong arrives within this timeout it is treated as half-open
     * and retired (default 600 ms). 0 disables probing (only the silent
     * threshold applies).
     */
    tokenLivenessProbeTimeoutMs?: number;
    inboundTokenCheckIntervalMs?: number;
    maxWsPayloadBytes?: number;
    disposeGraceMs?: number;
    /**
     * Read-only voice activity SSE (`GET /events`) heartbeat interval in ms
     * (default 15000). Test/advanced seam only; the contract fixes the default.
     */
    voiceEventsHeartbeatMs?: number;
    /**
     * Read-only voice activity SSE (`GET /events`) per-connection pending-delta
     * queue bound (default 64). Test/advanced seam only.
     */
    voiceEventsMaxQueue?: number;
}
export interface GatewayAddress {
    readonly address: string;
    readonly port: number;
    readonly family: 'IPv4' | 'IPv6';
}
export interface GatewayStats {
    /** Currently open authenticated WebSocket connections. */
    readonly connections: number;
    /** Open WebSocket connections authenticated with a long-lived gateway token. */
    readonly tokenConnections: number;
    /** Open loopback WebSocket connections authenticated with a one-time audio ticket. */
    readonly ticketConnections: number;
    /** Downstream audio chunks dropped because of slow-client backpressure (cumulative). */
    readonly droppedAudioChunks: number;
    /** Downstream audio frames handed to ws and flushed successfully (cumulative). */
    readonly sentAudioChunks: number;
    /** Downstream audioEnd frames dropped because the bounded queue overflowed (cumulative). */
    readonly droppedAudioEndFrames: number;
    /** Non-audio control frames dropped by the per-connection backpressure policy (cumulative). */
    readonly droppedControlFrames: number;
    /** Connections closed because their outbound buffer exceeded the hard per-connection cap (cumulative). */
    readonly closedSlowConsumers: number;
    /** Number of bound HTTP listeners (1 = loopback only, 2 = loopback + tailscale). */
    readonly listeners: number;
    /** Uplink per-connection/aggregate counters, reject categories and seq-gap evidence. */
    readonly uplink: GatewayUplinkDiagnostics;
}
export declare class RemoteGateway {
    private readonly host;
    private readonly tokens;
    private readonly audioTickets;
    private readonly logger;
    private readonly configuredPort;
    private readonly tailscaleEnabled;
    private readonly tailscaleAddress;
    private readonly sourceAllowlist;
    private readonly allowedOrigins;
    private readonly audioBackpressureBytes;
    private readonly maxQueuedAudioChunks;
    private readonly maxQueuedAudioEndFrames;
    private readonly maxQueuedAudioBytes;
    private readonly controlBackpressureBytes;
    private readonly maxOutboundBytesPerConnection;
    private readonly tokenVerifyCacheMs;
    private readonly authFailureLimit;
    private readonly authFailureWindowMs;
    private readonly authFailureCooldownMs;
    private readonly tokenRecheckIntervalMs;
    private readonly tokenIdleTimeoutMs;
    private readonly tokenLivenessSweepMs;
    private readonly tokenSupersedeIdleMs;
    private readonly tokenLivenessProbeTimeoutMs;
    private readonly inboundTokenCheckIntervalMs;
    private readonly maxWsPayloadBytes;
    private readonly disposeGraceMs;
    private readonly allowTestAddresses;
    /** Read-only voice activity SSE connections (`GET /events`, contract v1). */
    private readonly voiceEvents;
    private readonly conns;
    private readonly listeners;
    private readonly hostDisposers;
    private readonly resolvedSeen;
    /** Credential reminders currently known to gateway clients (requestId -> ref/fingerprint/notice). */
    private readonly knownCredentialRequests;
    /**
     * Newest-last bounded replay buffer of transcript lines seen from the host
     * (`onTranscript`): finalized user/assistant lines plus the latest live
     * assistant caption (from `output.transcript.updated`) of a reply that is
     * still in progress. Replayed to a (re)connecting client in `sendSnapshot` so
     * captions that were shed by congestion, arrived while the phone was offline,
     * or were emitted before the WS was re-established are restored. Successive
     * versions of the same in-progress assistant caption (same `runId`, same
     * stable `at`, `final:false`) replace each other here instead of stacking
     * partial drafts; the finalized line replaces its draft. Cleared at every
     * call boundary (`connecting` of a new call, and `idle`/`offline`/`error`
     * of a finished one) and whenever the internal `callId` of an incoming line
     * differs from the buffered lines, so a new call never inherits the previous
     * call's captions. In memory only; never persisted.
     */
    private readonly recentTranscripts;
    /** Parallel replay-buffer metadata (never sent on the wire): which entry is a live draft and for which run. */
    private readonly recentTranscriptMeta;
    /** Internal call id of the lines currently held in `recentTranscripts` (never sent on the wire). */
    private recentTranscriptsCallId;
    /** Short-lived token verification cache (sha256(token) -> outcome), only used with a revocation-aware store. */
    private readonly tokenCache;
    /** Per-source failed-auth counters used to throttle credential guessing from one address. */
    private readonly authFailures;
    private wss;
    private tailscaleActiveFlag;
    private starting;
    /** Raw doStart() promise (never wrapped by the failing-start disposal handler). */
    private startRaw;
    private disposed;
    private disposePromise;
    private recheckTimer;
    /** Token liveness timeout + stale same-token duplicate cleanup sweep. */
    private livenessTimer;
    private rechecking;
    private boundPort;
    private droppedAudioChunks;
    private sentAudioChunks;
    private droppedAudioEndFrames;
    private droppedControlFrames;
    private closedSlowConsumers;
    /** Cumulative gateway uplink counters for the current Host call (reset when a new call enters `connecting`). */
    private uplinkTotals;
    /** Bounded snapshots of recently closed connections (open connections are read live from `conns`). */
    private readonly closedUplinks;
    /** Current single audio source feeding MOSS (unique unmuted connection, or arbitration winner). */
    private selectedConn;
    /**
     * D: a forwarding-selected connection whose only voice evidence came from the
     * dense stationary warm-up (never dynamic speech) and which has become a
     * steady signal. It keeps forwarding as a filler (no >=400 ms Host hole) but
     * is NOT reported as the uplink source to clients/diagnostics until real
     * dynamic speech returns or a confirmed challenger replaces it.
     */
    private steadyHeldConn;
    /**
     * H4 global mute layer (legacy `call.mute` / `/control/mute`): gates every
     * current and future connection, independent of each connection's explicit mute.
     */
    private globalMuted;
    /** Arbitration switch summary for the current call (reset with uplink diagnostics). */
    private arbitrationSwitchCount;
    private arbitrationLastSwitchAt;
    /** Bounded per-call ring of source-arbitration decisions (numeric/enums only). */
    private arbitrationEvents;
    /** True when the host accepted the gateway mute bridge (explicit global mute via RPC). */
    private hostMuteBridgeInstalled;
    /** Trailing timer for the throttled host uplink-diagnostics report (M8). */
    private hostUplinkNotifyTimer;
    private hostUplinkLastNotifyAt;
    private lastHostState;
    private connSeq;
    constructor(options: RemoteGatewayOptions);
    /** Actual bound loopback port once started (or the configured port before start). */
    get port(): number;
    /** Bound listeners: always loopback, plus the explicit Tailscale address when enabled. */
    get addresses(): GatewayAddress[];
    get listening(): boolean;
    /**
     * True only while the optional second (Tailscale) listener is actually
     * bound. A failed Tailscale bind degrades to loopback-only and reports
     * false here (and `tailscaleEnabled: false` in the runtime snapshot).
     */
    get tailscaleActive(): boolean;
    /** Non-secret counters for diagnostics / tests. */
    getStats(): GatewayStats;
    /**
     * Non-secret uplink diagnostics snapshot: aggregate counters for the current
     * call plus per-connection counters for open sockets and the most recently
     * closed ones. `received` counts inbound `audio` frames that reached
     * `handleAudioFrame` (including rejected ones); frames dropped BEFORE that
     * because the socket was already closed/disposed or token re-verification
     * failed are NOT in `received` — they are counted under
     * `rejected.closedOrDisposed` / `rejected.tokenCheckError` instead.
     * `accepted` counts gateway-validated frames that advanced `lastSeq`;
     * `forwardedToHost` counts calls made to `host.sendAudioUp`; `host.accepted`
     * is only what the Host port reported — none of these means "MOSS received it".
     */
    getUplinkDiagnostics(): GatewayUplinkDiagnostics;
    /**
     * D: the connection currently reported as the uplink source. A steady-held
     * filler is forwarding-selected internally (so its real frames keep flowing
     * and it can still hand over on a confirmed challenger) but is not the
     * source shown to clients or diagnostics.
     */
    private effectiveSelectedConnection;
    /**
     * Client-safe uplink source summary (`selectedConnectionId` + `mode` only).
     * Shared by diagnostics and tailored `state` frames so both surfaces agree.
     */
    private currentUplinkSelection;
    /** Numeric/timestamp only opening voice summary for diagnostics. */
    private voiceSummarySnapshot;
    private uplinkConnectionSnapshot;
    private resetUplinkDiagnostics;
    /** Report the latest snapshot to the Host port (best-effort; never breaks audio handling). */
    private notifyHostUplinkDiagnostics;
    /**
     * M8: audio-frame hot path. Coalesce host diagnostics reports to at most one
     * per HOST_UPLINK_NOTIFY_INTERVAL_MS (leading + trailing edge): no snapshot
     * clone per 20 ms frame, while the final counters still reach the host.
     * State changes / connection close call notifyHostUplinkDiagnostics directly.
     */
    private scheduleHostUplinkDiagnostics;
    private countUplinkRejected;
    private countHostAudioResult;
    /** H4: effective mute = global mute layer OR this connection's explicit mute. */
    private isConnectionEffectivelyMuted;
    private countOpenUnmutedConnections;
    /** Per-connection effective mute map (diagnostics / explicit HTTP state query only). */
    private mutedConnectionsSnapshot;
    /** Mute summary reported to the Host (RPC state mirrors the same single source). */
    private muteStateSnapshot;
    private reportMuteState;
    /**
     * Adaptive voice detector (fix-voice-detect-2).
     *
     * A frame is voice only when:
     *  1. its RMS reaches max(VOICE_MIN_RMS, noiseFloor * VOICE_NOISE_FLOOR_FACTOR);
     *  2. it is not classified as steadySignal (the whole >=1 s dynamics window
     *     is stationary within the set/clear CV thresholds).
     *
     * The adaptive floor is fed ONLY by clearly non-voice frames (below the
     * absolute floor, or steadySignal) and is capped at 0.5 x VOICE_MIN_RMS, so
     * it can never rise to a connection's own speech level. Voice frames let it
     * decay slowly. Classification evidence is numeric/enum only.
     */
    private analyzeVoiceFrame;
    /** B: build a fresh one-frame challenge from this voice frame. */
    private createVoiceChallenge;
    /**
     * B/L-a: derive the summary counters from the retained sliding-window
     * evidence. Only the segment after the MOST RECENT >120 ms gap counts:
     * `bufferUplinkPreroll` discards everything before that gap, so counting the
     * carried-over older segment would confirm (and select) with only a post-gap
     * tail's worth of real audio (e.g. 80 ms) while reporting >=120 ms.
     */
    private recomputeVoiceChallenge;
    /**
     * L3: drop evidence that aged out of the confirmation window even when no
     * new voice frame arrives, so diagnostics (`challengeFrames`) and
     * confirmation never report a stale challenge. Never advances startAt (L1).
     */
    private pruneVoiceChallenge;
    /**
     * Record one accepted, non-muted frame. `voiceOnsetAt` / `lastVoiceAt` keep
     * the 1.2 s speech-burst activity used for diagnostics and incumbent hold.
     * H2 confirmation evidence is accumulated only while this connection is NOT
     * the selected source; a single-frame spike can never complete it.
     */
    private noteUplinkVoiceActivity;
    /**
     * H2: sustained voice confirmation — frames AND real audio duration, a
     * recent frame, at most one >120 ms inter-frame gap in the evidence, and a
     * tail that ends with at least two <=120 ms gaps (Medium-2). Evidence is
     * pruned by wall clock here so stale frames can never confirm (L3).
     */
    private challengeIsConfirmed;
    private challengeMeanRms;
    private isVoiceActive;
    /**
     * N1: does any other unmuted connection currently present live voice
     * evidence (a challenge whose last voice frame is within the confirmation
     * gap)? Used to withhold a NON-steady incumbent's non-voice frames during a
     * pending handover so MOSS does not first hear a stale silence run from the
     * previous speaker. The caller exempts a steadySignal incumbent: its frames
     * are noise and withholding them across a sparse challenger's whole
     * confirmation window only creates a Host frame hole (see handleAudioFrame).
     */
    private hasActiveVoiceChallenger;
    /**
     * Keep one real (never synthesized) frame in the bounded pre-roll FIFO.
     *
     * N3: the FIFO always starts at the current challenge's first voice frame
     * (challenge.startAt), preceded by at most VOICE_PREROLL_PRE_ONSET_MS of
     * real lead-in. A slow challenger (e.g. 20 ms frames delivered every 65 ms)
     * therefore keeps its very first frame through confirmation; the old
     * 300 ms wall trim dropped it right before it could be handed over.
     */
    private bufferUplinkPreroll;
    /**
     * Trim the pre-roll FIFO to an audio/frame budget.
     *
     * L1 (`evictNonVoiceFirst`): with sparse voice (e.g. one voice frame in six)
     * the flat 600 ms audio cap used to shift out the challenge's first voice
     * frames. The oldest non-voice frame is evicted before any voice frame;
     * voice frames are only evicted once every retained frame is voice (or the
     * frame-count bound is hit).
     *
     * M1 passes false: a gate-blocked confirmed challenger keeps only the newest
     * tail, so no voice/non-voice preference may stretch the retained audio past
     * the budget.
     */
    private trimUplinkPreroll;
    /**
     * M1: a challenger that is already confirmed but still held back by the
     * 1.15x energy gate while the incumbent keeps speaking is dual pickup of the
     * same talker: the Host is already receiving that audio from the incumbent.
     * If its retained pre-roll holds frames that arrived before the incumbent's
     * latest voice frame, trim it to the newest VOICE_ENERGY_GATE_MS tail and
     * keep trimming on later rejections so the tail keeps sliding. A challenger
     * whose retained frames all arrived after the incumbent stopped (N1) has no
     * overlap and keeps its full pre-roll, so its first voice frame is never
     * lost.
     */
    private tightenGateBlockedChallengerPreroll;
    /** Forward one frame to the Host and account for the call attempt. */
    private forwardUplinkFrame;
    /** H1/H2: hand over the whole real-audio pre-roll once, oldest frame first. */
    private flushConnectionPreroll;
    /**
     * B: does the candidate's challenge window show real energy dynamics?
     * Computed over ALL analysed RMS frames from challenge.startAt (including
     * low/dip frames the voice-only evidence list drops) or, as a fallback, over
     * the challenge evidence itself. High-confidence loud input (>=1024 RMS) is
     * exempt exactly like steadySignal. A dense stationary RMS>=36 residue has
     * CV ~0 and swing ~0, so it can never win a cold-start initial election.
     */
    private challengeHasEnergyDynamics;
    /** Select the strongest confirmed DYNAMIC voice candidate when there is no incumbent. */
    private pickInitialSelection;
    /** Append one bounded per-call arbitration event (numeric/enums only). */
    private pushArbitrationEvent;
    /**
     * H2/N1: a confirmed challenger may replace the incumbent when the
     * incumbent is no longer producing voice energy within the SHORT
     * VOICE_ENERGY_GATE_MS window (the previous speaker stopped / paused; RMS
     * is not comparable across devices), or when it is still producing voice
     * and the challenger has a real relative-energy advantage (same-talker dual
     * pickup prefers the louder mic instead of letting the latest onset
     * ping-pong every sentence). The 1.2 s VOICE_HOLD_MS never blocks this.
     */
    private pickConfirmedChallenger;
    /**
     * Change the selected source, reset stale challenges, and hand off its
     * pre-roll exactly once. Returns true when the selection actually changed
     * (in which case a tailored state frame was broadcast to every connection).
     */
    private setSelectedConnection;
    /**
     * Refresh the selected source.
     *
     * H1: with exactly ONE effectively-unmuted connection it is selected
     * unconditionally and every frame (including digital silence that MOSS VAD
     * needs) is forwarded. Voice arbitration runs only with >= 2 unmuted
     * connections; with none selected, frames wait in the bounded real-audio
     * pre-roll until a connection is confirmed.
     *
     * H2/N1: an incumbent keeps the stream while a challenger is still
     * confirming or while no confirmed challenger exists. Once a challenger is
     * confirmed it replaces the incumbent if it is louder while the incumbent
     * is still producing voice (short VOICE_ENERGY_GATE_MS window), or
     * immediately after that window regardless of relative energy.
     */
    private refreshArbitration;
    /** Forget a connection's voice activity/challenges and discard unforwarded pre-roll. */
    private clearConnectionVoiceState;
    /** Broadcast the current host call state tailored to each receiving connection. */
    private broadcastCurrentHostState;
    /**
     * Per-connection mute (WebSocket `mute` frame): affects only this socket's
     * uplink. Idempotent for mute/voice state: repeating the current state
     * changes nothing (so an Android socket-open `muted:false` only ever
     * restates its own default and never touches another connection's mute),
     * but the sending connection STILL gets a fresh tailored `state` frame back
     * so reconnect re-reports / duplicate frames settle the client's pending
     * mute request. No broadcast to other connections and no global-layer change.
     */
    private setConnectionMuted;
    /**
     * H4 explicit GLOBAL mute layer (legacy HTTP /control/mute, RPC call.mute via
     * the manager bridge). It gates every current AND future connection without
     * touching any connection's explicit WS mute: unmuting the global layer
     * never clears a microphone that its own device explicitly muted.
     */
    private setGlobalMuted;
    /**
     * Bind the listeners and subscribe to host events. Idempotent: later calls
     * return the same promise. Rejects if the gateway was disposed or if the
     * mandatory loopback listener cannot bind (in which case everything started
     * so far is closed). A failure to bind the optional second Tailscale
     * listener does NOT reject: the gateway degrades to loopback-only so the
     * desktop local-audio path keeps working, and logs a warning.
     */
    start(): Promise<GatewayAddress[]>;
    /**
     * Close every WebSocket and HTTP listener, unsubscribe host callbacks and
     * clear all timers. Safe to call multiple times and before start().
     */
    dispose(): Promise<void>;
    /**
     * Dispose implementation shared by `dispose()` and the failed-start path:
     * wait for an in-flight doStart() to settle (it notices `disposed` after
     * every await, closes any server it just created and rejects) before
     * tearing down whatever was actually bound.
     */
    private runDispose;
    private doStart;
    private configureHttpServer;
    private attachHost;
    /**
     * Build the `state` frame. The optional host metadata adds the call
     * generation (`callEpoch`, M-3), `callId`, and `recoverable` (M-2). Hosts
     * without the extended listener keep the historical `{type, state}` shape.
     */
    private stateFrame;
    /** Broadcast a `state` frame tailored to each receiving connection. */
    private broadcastState;
    /**
     * Read the current call status from the optional `getCallStatus` host hook,
     * falling back to the required `getCallState` for older hosts. Returns
     * `{state, info}` so callers can build `state` frames or epoch-aware
     * responses (M-2/M-3).
     */
    private readHostCallStatus;
    private handleTokenRevoked;
    private currentRevocationEpoch;
    /**
     * Short-lived token verification cache (L11): avoids hashing every token on
     * a burst of same-origin requests. Only used when the token store is
     * revocation-aware (numeric `revocationEpoch` and/or `onTokenRevoked`
     * notice), and every cached outcome is invalidated by an epoch change or a
     * revocation notice, so revocation stays immediate.
     */
    private tokenCacheSupported;
    private pruneTokenCache;
    private verifyTokenForRequest;
    /** Normalized remote address of a request, used for per-source auth throttling. */
    private authSource;
    private authThrottleRemaining;
    private recordAuthFailure;
    private clearAuthFailures;
    private doDispose;
    private logError;
    private verifyTokenSafe;
    /** Verify a presented token; a valid record's `expiresAt` lets the cache stop at expiry (H-2). */
    private verifyTokenDetailed;
    private isSourceAllowed;
    /**
     * Optional Origin allowlist (defence in depth). Native clients and
     * non-browser callers do not send Origin and remain allowed; a browser
     * Origin must be explicitly listed when the allowlist is configured.
     */
    private isOriginAllowed;
    private acceptJsonContentType;
    /**
     * Responses close the HTTP connection by default (`Connection: close`, and Node
     * really ends the socket after the response), for success AND error alike. The
     * gateway's HTTP server keeps Node's default 5 s `keepAliveTimeout`, while an
     * OkHttp client (the Android app builds its own with `retryOnConnectionFailure(false)`)
     * may pool idle connections for up to 5 minutes. A single-shot request that later
     * reuses such a server-closed socket fails before it ever reaches the gateway (the
     * phone's explicit hang-up used to be lost this way). Because the response itself
     * closes the connection, no client can keep it in its pool as a reusable socket —
     * including already-installed APKs that do not retry. A `Connection: close` request
     * header does NOT prevent OkHttp from reusing a pooled connection: the server's
     * response is what retires it.
     *
     * Only the successful GET `/state` reply opts out with `{ close: false }` and keeps
     * keep-alive for diagnostic/external polling; neither the Android app nor the desktop
     * client polls it (the desktop uses RPC). Errors on every route — `/state` included —
     * still close, as does the low-frequency GET `/interactions` that Android does call.
     */
    private sendJson;
    private sendError;
    private methodNotAllowed;
    private handleRequest;
    /** Throw a 503 HttpError when the gateway started disposing while a handler awaited. */
    private assertNotDisposed;
    /**
     * GET /events — read-only voice activity SSE (contract v1).
     *
     * Reached only after handleRequest's normal device-Bearer gate (and the
     * source/Origin allowlists + per-source auth-failure throttling, in that
     * order): there is no loopback exemption and audio tickets are never
     * considered here. Frames, the bounded queue/resync and the heartbeat are
     * owned by GatewayVoiceEventStreams (docs/voice-status.md §4.2); the
     * response never gets `Connection: close` or a `Content-Length`. Periodic
     * re-check, immediate revocation and dispose close these connections via
     * recheckConnections(), handleTokenRevoked() and doDispose().
     */
    private handleVoiceEventsRequest;
    /**
     * POST /pairing/redeem — exchange a short-lived QR pairing token for a
     * long-lived device token.
     *
     * Auth: `Authorization: Bearer <pairing token>` — the pairing token itself is
     * the authorization credential, so no owner peer/Cookie/device token is
     * required. This is the ONLY endpoint that accepts pairing tokens; the
     * generic HTTP gate and the /audio WebSocket accept device tokens only.
     *
     * The store atomically consumes the pairing record and mints a new device
     * token (new id, same label unless `{label}` overrides it, kind `'device'`,
     * no expiry). The device plaintext is returned exactly once in the fixed
     * success shape `{ok:true, token, record:{id,label,kind,createdAt}, expiresAt:null}`.
     */
    private handlePairingRedeemRequest;
    private handleAnswerRequest;
    private handleCredentialsRequest;
    private handleMuteRequest;
    private handleInterruptRequest;
    /**
     * POST /control/call.start — start the single host-wide MOSS call, or join it
     * when another surface (desktop) already started it. Idempotent because
     * `host.startCall` is; `alreadyActive` only tells the caller whether this
     * request triggered the call or joined an existing one. When the host port
     * does not implement `startCall` the gateway reports 501 (never silently
     * pretends a call exists).
     */
    private handleCallStartRequest;
    /**
     * POST /control/call.stop — a remote client hanging up its own audio does not
     * need this endpoint: without `{stopHost: true}` it NEVER calls
     * `host.stopCall`, it only reports that nothing was stopped. An explicit
     * `stopHost: true` is the only path that ends the host-wide MOSS session.
     */
    private handleCallStopRequest;
    private handleUpgrade;
    private processUpgrade;
    private acceptConnection;
    private dropConnection;
    /**
     * M1/M2: decide whether an OLDER same-token/same-address connection has to
     * yield to a newer socket from the same token. Two independent signals:
     *
     *  - it has been silent for `tokenSupersedeIdleMs`. The default (5 s) is
     *    2.5x the 2 s client-diagnostics heartbeat that an idle/muted Android
     *    connection keeps sending (plus its 10 s app ping), so a live socket
     *    that is merely quiet never reaches this threshold;
     *  - it is a half-open leftover of a reconnect. Waiting for the silent
     *    threshold would keep that socket in arbitration for seconds, so a
     *    WebSocket protocol ping probes its TCP path: any live client (even one
     *    sending only heartbeats, no audio) answers pong automatically, while a
     *    dead one does not within `tokenLivenessProbeTimeoutMs` and is retired.
     *    This bounds the reconnect overlap window by the probe timeout instead
     *    of the heartbeat-aligned silent threshold.
     *
     * `allowEarlyProbe` is true right when a newer socket authenticates (probe
     * even a recently-heard older socket, so a half-open socket that died
     * mid-stream is retired within one probe timeout). Later re-checks only
     * probe once the last inbound frame/pong is older than
     * TOKEN_LIVENESS_REPROBE_MS, so a healthy stream is not pinged per frame.
     */
    private retireOlderTokenIfDead;
    /**
     * Retire a stale token connection that a newer socket from the same token
     * and remote address has superseded. It is removed from arbitration/uplink
     * immediately (so it cannot stay the incumbent), then closed gracefully;
     * the socket is terminated only if it ignores the close frame.
     */
    private supersedeStaleTokenConnections;
    /**
     * M2: a newer socket can start sending audio before the periodic sweep (or
     * the accept-time probe) has retired an older half-open socket that still
     * occupies arbitration. Re-run the same-token stale check on inbound frames
     * of the newer connection (called from handleWsMessage, i.e. only for
     * non-closed connections); an in-flight probe is never duplicated and a
     * recent pong suppresses re-probing, so this stays cheap at audio rate.
     */
    private recheckStaleTokenSiblings;
    /**
     * Periodic sweep for token-authenticated sockets:
     *  - no inbound frame for `tokenIdleTimeoutMs` -> dead/half-open, close;
     *  - an older same-token/same-address socket while a newer socket from that
     *    token is open -> retire it when it stayed silent for
     *    `tokenSupersedeIdleMs` or fails the WebSocket ping probe (a reconnect
     *    that overlapped the old socket's TCP death).
     * Ticket (desktop loopback) connections are exempt from both.
     */
    private sweepTokenConnections;
    private retireStaleTokenConnection;
    /**
     * Remove a dead/stale connection from the active set immediately, send a
     * graceful close frame, and terminate only if the peer never completes the
     * close handshake within the grace period.
     */
    private retireConnection;
    private closeUnauthorized;
    /** Do not let a peer that ignores the close frame keep the socket alive. */
    private armCloseTimer;
    /**
     * Close a connection whose outbound buffer reached the hard per-connection
     * limit. Unlike the audio queue (which sheds chunks), control frames must
     * not grow without bound: the slow consumer is disconnected (1013) and the
     * usual grace timer terminates it if it ignores the close frame.
     */
    private closeSlowConsumer;
    private recheckConnections;
    private bufferedBytes;
    /** Hand one already-serialized frame to ws; returns false when the send failed. */
    private sendRaw;
    /**
     * Control-frame priorities for the M1 backpressure policy:
     *  - `droppable`: transient broadcasts are shed while the socket is above the
     *    control high-water mark; they are recoverable from the RPC state poll /
     *    reconnect snapshot. `state` frames are NOT droppable (L5): they confirm
     *    mute changes and must not disappear under backpressure.
     *  - `important`: interaction + credential + `transcript` frames are kept (still
     *    subject to the hard per-connection socket buffer cap, which closes the
     *    socket). Captions were previously `droppable`: a long spoken reply streams
     *    continuous downlink audio, and while the socket buffer sat above the soft
     *    high-water mark every finalized caption was silently dropped. The audio
     *    path still has its own queue; caption frames are small, so keeping them is
     *    cheap and the caption can no longer disappear while audio keeps playing.
     *  - `error`: error frames are dropped while congested (never let an error
     *    storm deepen a congested socket).
     *  - `pong`: pongs are coalesced to the latest `t` while congested and sent
     *    once the socket drains.
     */
    private sendControl;
    private sendControlText;
    /** Send the coalesced pong once the socket is back below the control high-water mark. */
    private flushPendingPong;
    private sendWsError;
    /** Frame types that must not be shed by the soft control high-water mark. */
    private static controlPriorityOf;
    private broadcast;
    /** Restore the reconnect snapshot: current state, then one `interaction` frame per pending request. */
    private sendSnapshot;
    /**
     * Snapshot of sanitized pending credential reminders reported by the host.
     * Returns null (NOT an empty array) when the host read fails or returns a
     * non-array: the caller must skip this reconcile round instead of treating
     * the failure as "every reminder was cleared" (L1).
     */
    private readPendingCredentialRequests;
    /**
     * Reconcile the gateway's view of credential reminders with the host and
     * broadcast the difference:
     *  - new or updated reminder -> `{type:'credential-request', request}`
     *  - removed reminder        -> `{type:'credentialRequestResolved', requestId, ref}`
     * Hosts that do not implement the optional reminder hooks are silently
     * ignored (the gateway never invents reminders on its own). Durable state is
     * de-duplicated by requestId and by ref and bounded to
     * MAX_KNOWN_CREDENTIAL_REQUESTS entries (P3-4 / M3).
     */
    private syncCredentialRequests;
    private broadcastInteractionResolved;
    private handleHostTranscript;
    /**
     * Wire shape of a transcript frame: `{type, role, text, at}` plus the
     * optional `turn` for turn-keyed user captions. Lines without a turn keep
     * the exact historical shape (no extra fields); revision/final/runId stay
     * internal to Host/gateway state.
     */
    private transcriptWireFrame;
    private broadcastAudio;
    /**
     * H-1: broadcast a standalone `audioEnd{runId}` announced by the Host
     * (`onRunAudioEnd`) for a run whose final carrier chunk was already flushed
     * with `scopeEnd:true` at `response.audio.done`. Ordered after every audio
     * frame already queued (the queue is FIFO), coalesced per run while queued,
     * and M-4 `dropped` accounting is applied at send time exactly like the
     * carrier-following audioEnd.
     */
    private broadcastAudioEnd;
    private enqueueAudio;
    /**
     * M-4: account for one dropped pending entry. Dropping an audio chunk also
     * taints its run for THIS connection: the next audioEnd sent to it carries
     * `dropped: <count>` so the client will not report a whole-run `playedRun`.
     */
    private recordAudioDrop;
    /** M-4: the audioEnd frame for a connection, with `dropped` when chunks of the run were shed. */
    private audioEndFrameFor;
    /**
     * Bounded queue (L9): at most `maxQueuedAudioChunks` audio frames,
     * `maxQueuedAudioEndFrames` audioEnd frames and `maxQueuedAudioBytes` bytes
     * per connection. Audio frames are dropped oldest-first; audioEnd frames are
     * only dropped when there is no audio frame left to shed.
     */
    private enforceQueueBounds;
    /**
     * Backpressure policy per connection:
     *  - Audio frames and audioEnd frames are queued in order.
     *  - Frames are handed to ws only while `ws.bufferedAmount` is at or below
     *    the high-water mark (default 4 MB).
     *  - The queue is bounded: `maxQueuedAudioChunks` audio frames,
     *    `maxQueuedAudioEndFrames` audioEnd frames (coalesced per run) and
     *    `maxQueuedAudioBytes` total bytes. The OLDEST unsent audio frames are
     *    dropped and counted; audioEnd entries are shed only as a last resort.
     *  - Every ws.send callback, and a short retry timer while anything is still
     *    queued, calls this method again so the queue drains as the socket
     *    becomes writable. A slow client therefore never causes unbounded
     *    memory growth and never blocks the host.
     */
    private shedAndFlush;
    private scheduleFlushRetry;
    private clearFlushTimer;
    private handleWsMessage;
    private handleAudioFrame;
    /**
     * H7/N1: accept one Android `client-diagnostics` report (whitelist + numeric
     * bounds, no reply on invalid input) and hand the sanitized report to the
     * host. The report is cumulative for the client session, so the host
     * replaces its stored copy wholesale.
     *
     * Frame-level envelope checks (schema/v/final/at/uptimeMs, and `uplink` /
     * `capture` being objects) decide whether this is a diagnostics frame at
     * all. Inside the two counter groups every known field is validated
     * INDEPENDENTLY: one invalid/out-of-range counter is dropped on its own and
     * the rest of the evidence (including capture phase/active and every other
     * counter) is still stored. In particular a legacy negative
     * `lastRebuildGapMs` (make-before-break overlap, e.g. -25) is accepted
     * within -60000..∞ and can never silence the whole frame.
     */
    private handleClientDiagnosticsFrame;
    private emitPlaybackEvent;
    private handlePlayedFrame;
    private handlePlayedRunFrame;
    private handleInterruptFrame;
    private handleMuteFrame;
    private handlePingFrame;
}
