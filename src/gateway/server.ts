/**
 * Remote access gateway for dsh-moss-concertante.
 *
 * A plugin-owned `node:http` + `ws` server for the native Android client and
 * the desktop fallback browser entry. It is deliberately independent of the
 * DSH WebServer and of the MOSS connection: the manager talks to it only
 * through `GatewayHostPort` (see ports.ts), and every HTTP/WS request is
 * authenticated with a plugin device token (`tokens.verifyToken`, constant time,
 * re-checked on every request and periodically for established sockets). The
 * only exception is `POST /pairing/redeem`, which accepts a short-lived,
 * one-time pairing token as its own Bearer and exchanges it (via
 * `tokens.redeemPairingToken`) for a new long-lived device token; pairing
 * tokens are rejected everywhere else.
 *
 * Listeners:
 *  - `127.0.0.1:<port>` is always bound (loopback only).
 *  - When `tailscaleEnabled` is true, a SECOND http.Server is bound to the
 *    explicit `tailscaleAddress` IP on the same port. Wildcards (`0.0.0.0`,
 *    `::`) and hostnames are rejected: the gateway never exposes itself on
 *    all interfaces. Binding the second listener is best-effort: if it fails
 *    the gateway degrades to loopback-only (desktop local audio keeps
 *    working), logs a warning and reports `tailscaleActive === false`.
 *
 * Protocol: see docs/client-protocol.md. Frame types are validated strictly;
 * malformed input never crashes the server and never reaches the host.
 */
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallState, InteractionRequest } from '../types.js';
import type {
  AudioUplinkResult,
  AudioOutChunk,
  GatewayArbitrationEvent,
  GatewayArbitrationEventReason,
  GatewayArbitrationDiagnostics,
  GatewayHostPort,
  GatewayLogger,
  GatewayMuteConnectionState,
  GatewayMuteState,
  GatewayUplinkConnectionDiagnostics,
  GatewayUplinkCounters,
  GatewayUplinkDiagnostics,
  GatewayUplinkHostResults,
  GatewayUplinkRejected,
  GatewayUplinkSelection,
  GatewayVoiceSummaryDiagnostics,
  HostStateInfo,
  InteractionAnswer,
  PlaybackEvent,
  QuestionAnswer,
  TokenPort,
  TranscriptLine,
} from './ports.js';
import type { CredentialRequestNotice } from '../credentials/tools.js';
import { GatewayVoiceEventStreams } from './events.js';
import { VOICE_EVENTS_HEARTBEAT_MS, VOICE_EVENTS_MAX_QUEUE } from '../voice-activity-sse.js';
import type { VoiceActivitySource } from '../voice-activity-sse.js';

// ---------------------------------------------------------------------------
// ws (loaded via createRequire so the module runs from TS source and dist/)
// ---------------------------------------------------------------------------

interface WsLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
  send(data: string | Buffer | Uint8Array, options?: { binary?: boolean }, cb?: (err?: Error | null) => void): void;
  send(data: string | Buffer | Uint8Array, cb?: (err?: Error | null) => void): void;
  /** WebSocket protocol-level ping (used only to probe whether a quiet duplicate socket is still alive). */
  ping?(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

interface WsServerOptions {
  noServer?: boolean;
  maxPayload?: number;
  perMessageDeflate?: boolean;
  clientTracking?: boolean;
  handleProtocols?: (protocols: Set<string>, request: IncomingMessage) => string | false;
}

interface WsServerLike {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: WsLike, req: IncomingMessage) => void): void;
  close(cb?: (err?: Error) => void): void;
}

interface WsServerCtor {
  new (options: WsServerOptions): WsServerLike;
}

const nodeRequire = createRequire(import.meta.url);
const WebSocketServerCtor = nodeRequire('ws').WebSocketServer as WsServerCtor;

/** sha256 hex of the presented token; matches JsonStore's token hashing (kept local so the gateway imports no sibling module). */
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Constants / public option & result types
// ---------------------------------------------------------------------------

const LOOPBACK_HOST = '127.0.0.1';
const WS_PATH = '/audio';
/** The only endpoint that accepts a short-lived pairing token (as its own Bearer). */
const PAIRING_REDEEM_PATH = '/pairing/redeem';
/**
 * `redeemPairingToken` failure codes that mean "this is not a usable pairing
 * token" (401 invalid-token). `already-consumed` is answered with 410 instead.
 */
const PAIRING_REDEEM_INVALID_CODES: ReadonlySet<string> = new Set([
  'invalid-token',
  'expired',
  'revoked',
  'not-pairing-token',
]);
const WS_OPEN = 1;
const WS_SUBPROTOCOL = 'moss-concertante.v1';
const BEARER_SUBPROTOCOL_PREFIX = 'bearer.';
const TICKET_SUBPROTOCOL_PREFIX = 'ticket.';
const TICKET_QUERY_PARAM = 'ticket';
const TOKEN_CHECK_ERROR_CLOSE_GRACE_MS = 1000;
/** App-defined close codes: an older same-token socket yielded to the newer one. */
const WS_CLOSE_SUPERSEDED = 4001;
/** App-defined close code: token socket sent no inbound frame within tokenIdleTimeoutMs. */
const WS_CLOSE_TOKEN_IDLE_TIMEOUT = 4002;
/** Grace after a soft retire (close frame sent) before the stale socket is terminated. */
const RETIRED_CONNECTION_TERMINATE_GRACE_MS = 2_000;
/**
 * M1/M2: an older same-token socket whose last inbound frame OR pong is older
 * than this is probed again (ms). Keeps a live quiet socket from being pinged
 * on every audio frame of the newer connection while still re-probing quickly
 * when a previously-live socket dies mid-stream.
 */
const TOKEN_LIVENESS_REPROBE_MS = 400;
const BACKPRESSURE_RETRY_MS = 20;
const RESOLVED_MEMORY = 2048;
const MAX_AUDIO_FRAME_BYTES = 1024;
/** Upper-bound audio duration of one missing max-size uplink frame at 16 kHz mono PCM16 (32 ms). */
const MAX_AUDIO_FRAME_MS = (MAX_AUDIO_FRAME_BYTES / 2 / 16_000) * 1000;
const MAX_AUDIO_BASE64_CHARS = 1368; // ceil(1024 / 3) * 4
/**
 * Voice detection for multi-connection source arbitration. Single unmuted
 * connections bypass voice detection entirely (all of their frames, including
 * silence, feed MOSS VAD).
 *
 * Calibration (diagnostics 3ee6992a-*): a PC ticket connection with its
 * microphone hardware OFF streamed a constant ~32 RMS residue
 * (lastRms=32.24, speechRms=33.2, noiseFloorRms=2.02) and the old absolute
 * floor RMS 16 classified 1489/1507 frames as voice, so its noise floor never
 * rose and it held the uplink. The real phone speech on the same call was
 * speechRms=136.5 (noiseFloorRms=2.38). The absolute floor is therefore 36
 * (~-59 dBFS): above the inert-residue band (32-33.2) while still well below
 * the quiet RMS 40 speech covered by H1/the quiet challenger regression.
 */
const VOICE_MIN_RMS = 36;
/** A frame must exceed the adapted noise floor by this factor to count as voice. */
const VOICE_NOISE_FLOOR_FACTOR = 1.6;
/** Slow EMA used to track a connection's room-noise RMS while non-voice frames arrive. */
const VOICE_NOISE_FLOOR_EMA = 0.05;
/**
 * fix-voice-detect-2: conservative ceiling for the adaptive noise floor:
 * 0.5 x VOICE_MIN_RMS = 18. The relative threshold floor*1.6 is therefore
 * always <= 28.8 < 36 and can never reject speech slightly above the absolute
 * floor. Only below-absolute or steadySignal frames feed the EMA; a steady
 * quiet signal can no longer raise the floor to its own level and lock later
 * real quiet speech out forever (review High-1).
 */
const VOICE_NOISE_FLOOR_MAX_RMS = VOICE_MIN_RMS * 0.5;
/**
 * fix-voice-detect-2 (review High-1 / Medium-1): a *recoverable* steady-signal
 * flag replaces the old permanent "stationary frames raise the floor" lock.
 *
 * Dynamics window: the last VOICE_RMS_HISTORY_FRAMES = 52 frame RMS values,
 * extended beyond 52 frames when the audio is shorter than 20 ms per frame so
 * the window always holds at least VOICE_STEADY_MIN_SPAN_MS of real audio
 * (hard-capped at VOICE_RMS_HISTORY_MAX_FRAMES). 20 ms frames cover
 * 52 x 20 = 1040 ms, 32 ms frames cover 1664 ms; the old wall-clock "now minus
 * oldest timestamp" span is NOT used because bursty/slow delivery let a fast
 * reconnect burst or a 100 ms-cadence stream reach/never reach 1 s at the
 * wrong number of frames (review L-b). (The previous 12-frame/240 ms window
 * was far too eager and, via the floor raise, permanent.)
 *
 * steadySignal is SET only when the whole window is stationary: CV
 * (stddev/mean) < 0.06, the SUM OF ACTUAL FRAME AUDIO DURATIONS in the window
 * >= 1000 ms, mean RMS >= 8 (not digital silence) and mean RMS <
 * VOICE_STEADY_MAX_RMS. While set, every frame is
 * noise regardless of its amplitude (reason `steadySignal`), including loud
 * constant tones such as the review's RMS 100 sine (old code exempted all RMS
 * >= 96 as "loud speech", which let loud hums seize the uplink).
 *
 * It is CLEARED with hysteresis as soon as CV >= 0.10 (or the window becomes
 * loud high-confidence input >= 1024 RMS); the very next frames are classified
 * by the normal rules again. No threshold is raised permanently, so real quiet
 * speech after a steady segment is accepted and can be selected/forwarded.
 *
 * steadySignal is a classification of the CONNECTION's input, not a reason to
 * cut off an already selected stream: a selected steady source keeps
 * forwarding its real frames (a sudden upward switch used to leave MOSS with a
 * long hole and an open turn that no VAD endpoint could close). What it loses
 * is the ability to BLOCK challengers: it is never picked as a new source, its
 * frames never accumulate challenge evidence, and while it is the incumbent
 * the relative-energy gate treats it as not speaking, so a confirmed
 * challenger takes over immediately and stops its forwarding.
 *
 * VOICE_STEADY_MAX_RMS = 1024 (~-30 dBFS RMS) is a deliberately high
 * "high-confidence loud" exemption: clipped/near-full-scale sustained input
 * (and the existing N1/N3/H2 regression fixtures with constant RMS 1200) is
 * treated as speech even when steady. The old 96 cap was the Medium-1 bug.
 */
const VOICE_RMS_HISTORY_FRAMES = 52;
/** Hard memory bound for the duration-aware window (short frames only). */
const VOICE_RMS_HISTORY_MAX_FRAMES = 2048;
const VOICE_STEADY_SET_CV = 0.06;
const VOICE_STEADY_CLEAR_CV = 0.1;
const VOICE_STEADY_MIN_SPAN_MS = 1_000;
/** Below this window mean the signal is effectively silence / residue, not a steady signal. */
const VOICE_STEADY_MIN_RMS = 8;
/** At/above this mean RMS the input is high-confidence loud (see comment above). */
const VOICE_STEADY_MAX_RMS = 1024;
/**
 * Source arbitration voice-activity horizon (1.2 s): a connection stays
 * "voice active" (diagnostics / fallback retention) for this long after its
 * last voice-energy frame. It keeps the selected source while NO confirmed
 * challenger exists. It must never block a confirmed challenger's handover
 * (see VOICE_ENERGY_GATE_MS): that was the N1 regression which dropped the
 * first ~1 s of the next, quieter speaker.
 */
const VOICE_HOLD_MS = 1_200;
/**
 * N1: the relative-energy advantage gate is only valid while the incumbent is
 * itself still producing voice energy in this short window (its microphone
 * is picking up the current talker). Mic RMS is NOT comparable across devices
 * (near-field PC mic vs far-field phone mic), so once the incumbent has been
 * without voice energy for longer than this, a confirmed challenger takes
 * over immediately regardless of its absolute level.
 */
const VOICE_ENERGY_GATE_MS = 200;
/**
 * H2/B: a challenger must present sustained voice for at least this much audio
 * (and this many voice frames) inside the sliding confirmation window before
 * it may pre-empt the selected source. Real speech has micro-pauses longer
 * than VOICE_CONFIRM_MAX_GAP_MS: a single such gap no longer discards
 * accumulated evidence, it only has to stay inside VOICE_CONFIRM_WINDOW_MS.
 * L-a: only the evidence AFTER the newest >120 ms gap counts toward the
 * >=4 frames / >=120 ms audio confirmation threshold. The single carried-over
 * long gap may stay in the evidence list (for the tail/long-gap checks), but
 * its old frames, which the pre-roll already discarded at the discontinuity,
 * can never make a post-gap 80 ms burst look like 120 ms.
 * An isolated single spike before a long gap is still discarded, so a single
 * 20-32 ms click/noise frame can never steal the uplink.
 */
const VOICE_CONFIRM_MS = 120;
const VOICE_CONFIRM_MIN_FRAMES = 4;
const VOICE_CONFIRM_MAX_GAP_MS = 120;
/**
 * fix-voice-detect-2 (review High-2): the confirmation window was 400 ms, but
 * the worst legal cadence (20 ms frames every 120 ms) needs 6 voice frames
 * x 120 ms = 600 ms of wall clock to collect 120 ms of audio. 800 ms covers
 * that worst case with 200 ms of margin, so 20 ms frames at a 100 ms cadence
 * (12 voice frames / 1.2 s) confirm at the 6th frame instead of never.
 * Evidence older than this (wall clock) no longer contributes.
 */
const VOICE_CONFIRM_WINDOW_MS = 800;
/**
 * Medium-2: a sliding window must not let isolated loud frames add up to a
 * challenge. Inside the retained evidence:
 *  - at most ONE inter-frame gap may exceed VOICE_CONFIRM_MAX_GAP_MS, and
 *  - the tail must end with at least two short gaps (last three frames spaced
 *    <= 120 ms), so a lone trailing spike cannot complete the phrase.
 * A second long gap collapses the evidence to the segment after it (the new
 * phrase), so stale clicks cannot keep poisoning later real speech.
 */
const VOICE_CONFIRM_MAX_LONG_GAPS = 1;
const VOICE_CONFIRM_TAIL_SHORT_GAPS = 2;
/** B: a lone stale spike is not phrase evidence; >=2 prior frames survive a micro-pause. */
const VOICE_CONFIRM_RETAIN_MIN_FRAMES = 2;
/**
 * Warm-up stationary suppression (regression: PC startup residue stole the
 * uplink for ~1 s right after a call connected).
 *
 * Before the >=1 s steadySignal window fills, a DENSE constant-envelope stream
 * (PC dead-mic residue, sustained hum) used to be classified as voice on every
 * frame, so four frames confirmed it and it won the initial selection. A frame
 * in the warm-up is now rejected as `stationary` when the last few RMS values
 * (a) arrive without a >120 ms delivery gap (dense stream, not sparse speech),
 * (b) are not high-confidence loud (>= VOICE_STEADY_MAX_RMS), and
 * (c) have CV < VOICE_DYNAMIC_MIN_CV AND relative swing < VOICE_DYNAMIC_MIN_SWING.
 * Real quiet speech with variance and sparse (slow) challengers keep their
 * voice classification. The steadySignal flag itself is NOT moved earlier; it
 * still requires >= VOICE_STEADY_MIN_SPAN_MS of window audio.
 */
const VOICE_STATIONARY_WINDOW_FRAMES = 6;
const VOICE_STATIONARY_MIN_FRAMES = 3;
/** Tighter 3-frame run check: constant residue is caught even after low lead-in frames. */
const VOICE_STATIONARY_TIGHT_FRAMES = 3;
const VOICE_STATIONARY_TIGHT_MAX_CV = 0.06;
const VOICE_STATIONARY_TIGHT_MAX_SWING = 0.15;
/** A dense stream arrives on a continuous cadence; sparse voice is 100-120 ms apart. */
const VOICE_STATIONARY_DENSE_MAX_GAP_MS = 80;
/** Short-window dynamics needed to call a non-loud frame real speech. */
const VOICE_DYNAMIC_MIN_CV = 0.1;
const VOICE_DYNAMIC_MIN_SWING = 0.25;
/** Bounded per-call arbitration event ring (diagnostics only, numeric/enums). */
const MAX_ARBITRATION_EVENTS = 64;
/** Per-connection opening voice summary: first 2 s and at most the first 60 frames. */
const VOICE_SUMMARY_WINDOW_MS = 2_000;
const VOICE_SUMMARY_MAX_FRAMES = 60;
/**
 * H1/H2/N1/N3: real-audio preroll handed over together when a connection is
 * first selected or when a confirmed challenger replaces the incumbent. Only
 * actual received PCM16 frames are kept (never synthesized silence).
 *
 * The preroll is aligned with the current challenge's first voice frame
 * (challenge.startAt): everything older than its short real lead-in is
 * discarded, and the burst is retained for the WHOLE arbitration window.
 * Confirmation alone can span ~600 ms of wall time at slow delivery (20 ms
 * frames at the 120 ms maximum gap need 6 frames) and the relative-energy
 * gate adds up to VOICE_ENERGY_GATE_MS, so the previous 300 ms wall / 200 ms
 * audio caps truncated the beginning of the handover speech. The caps below
 * bound memory while covering that full window; trimming NEVER drops the
 * start of a burst that fits in the window and never fills with silence.
 * L1: when the 600 ms audio cap does bind (sparse voice, e.g. one voice frame
 * in six) the oldest NON-voice frames are evicted first, so the voice frames
 * at the start of the challenge survive.
 * M1: 600 ms only covers the not-yet-confirmed phase and non-overlapping
 * onsets. A confirmed challenger that is rejected by the 1.15x energy gate
 * while the incumbent keeps speaking is dual pickup of the same talker: the
 * Host already receives that audio from the incumbent, so its pre-roll is
 * tightened to a <= VOICE_ENERGY_GATE_MS tail (never replayed as a 600 ms
 * duplicate).
 */
const VOICE_PREROLL_MAX_AUDIO_MS = 600;
const VOICE_PREROLL_MAX_FRAMES = 200;
/** Weak syllable lead-in kept before the first voice-classified frame (never synthesized). */
const VOICE_PREROLL_PRE_ONSET_MS = 80;
/**
 * H2: while the incumbent itself is still producing voice energy (within
 * VOICE_ENERGY_GATE_MS), a challenger (e.g. the other microphone picking up
 * the SAME talker) must be meaningfully louder before it may take over. This
 * avoids "latest onset wins" swapping sources every sentence while still
 * letting a genuinely louder source win after confirmation.
 */
const VOICE_CHALLENGER_ENERGY_ADVANTAGE = 1.15;
/** Upper bound for id fields echoed back in playback receipts (runId/turnId/chunkId). */
const MAX_RECEIPT_ID_CHARS = 128;
/** Upper bound for a client-reported `interrupt.playedMs` (one hour). */
const MAX_PLAYED_MS = 3_600_000;
/** Hard cap on cached token-verification outcomes. */
const TOKEN_VERIFY_CACHE_MAX = 256;
/** Hard cap on tracked source addresses for auth-failure throttling. */
const AUTH_FAILURE_MAP_MAX = 1024;
/** Hard cap on the number of credential reminders replayed/remembered. */
const MAX_KNOWN_CREDENTIAL_REQUESTS = 64;
/**
 * Maximum number of finalized transcript lines the gateway keeps for reconnect replay
 * (same bound as the desktop `state.recentTranscript` ring buffer). Oldest lines fall out.
 */
const MAX_REPLAYED_TRANSCRIPTS = 50;
/**
 * M8: minimum spacing between host uplink-diagnostic reports on the audio hot
 * path. Building/cloning the full snapshot per 20 ms frame was pure write
 * amplification; snapshots are now coalesced and sent at most ~once per
 * second (plus immediately on connection close).
 */
const HOST_UPLINK_NOTIFY_INTERVAL_MS = 1_000;
/** H7 client-diagnostics frame contract (see docs/client-protocol.md). */
const CLIENT_DIAGNOSTICS_SCHEMA = 'moss-concertante/client-diagnostics/v1';
const CLIENT_DIAGNOSTICS_MAX_PHASE_CHARS = 32;
const CLIENT_DIAGNOSTICS_UPLINK_INT_KEYS = [
  'capturedFrames', 'sentOk', 'sentBytes', 'queueFrames', 'queueMs', 'maxQueueBytes', 'queueAtDrop',
  'dropNotReady', 'dropMuted', 'dropNoSocket', 'dropBackpressure', 'dropEncodeError', 'dropSendFalse', 'dropQueueOverflow',
  'droppedOverflowMs', 'droppedBackpressureMs', 'droppedNotReadyMs',
  'prerollFrames', 'prerollBytes', 'prerollFlushedFrames', 'prerollDroppedFrames', 'prerollCapacityMs',
  'seqGapCount', 'seqSkippedTotal', 'lastSeq', 'allocatedSeq',
  'reconnectCount', 'connectionCount', 'notReadyTotalMs', 'maxNotReadyMs',
] as const;
/** May legitimately be -1 (no frame/sequence yet or platform does not expose). */
const CLIENT_DIAGNOSTICS_UPLINK_MINUS_ONE_KEYS: ReadonlySet<string> = new Set(['lastSeq', 'allocatedSeq']);
const CLIENT_DIAGNOSTICS_CAPTURE_INT_KEYS = [
  'framesProduced', 'samplesProduced', 'actualRate', 'overrunCount',
  'readCalls', 'readZero', 'readErrorsDeadObject', 'readErrorsInvalidOperation', 'readErrorsBadValue', 'readErrorsOther',
  'readDtMaxMs', 'readDtOver40', 'readDtOver60', 'readDtOver100', 'readDtOver150',
  'frameIntervalMaxMs', 'startToFirstFrameMs',
  'rebuildCount', 'retryCount', 'lastRebuildGapMs', 'lastRebuildOverlapMs', 'cumulativeGapMs',
  'chunkerTailFlushedBytes', 'chunkerDiscardedBytes',
  // fix-review-capture / H7 follow-up: seq-continuous-but-missing-audio evidence.
  // Optional keys (older clients omit them); when present they must be valid.
  'bufferedNewDroppedFrames', 'duplicateDroppedFrames', 'duplicateDroppedMs',
  'newCandidateTimeouts', 'unusableCandidateFrames',
  // AEC / capture-route evidence (optional; older clients omit them). 0/1
  // flags are reported as integers so the numeric sanitizer keeps them.
  'source', 'routedDeviceType', 'routedDeviceId', 'audioMode',
  'aecAvailable', 'aecRequested', 'aecEnabled', 'aecSessionId',
  'playbackUsage', 'playbackContentType', 'outputSampleRate', 'scoBandwidth',
  // fix-mute-ux: evidence that AudioRecord kept reading while the uplink gate
  // was muted (frames are dropped at enqueue before encoding/sending).
  'mutedReadBuffers', 'mutedSamplesDiscarded', 'mutedCapturingMs',
  // fix-bt-first-attempt: wall-clock epoch ms of the most recent bluetooth
  // route failure in this call (0 = no failure yet). Kept after a later ready
  // so "did the first attempt fail?" stays answerable; cleared on attach.
  'lastRouteFailureAt',
  // Output-route diagnostics (pure diagnostics, zero behavior change): Android
  // always writes these keys. sdkInt is the platform API level; sco*At are
  // epoch ms (0 = never) and sco*Count are per-call counters; scoLastState is
  // the last SCO connection state (0 none / 1 ERROR / 2 DISCONNECTED /
  // 3 CONNECTING / 4 CONNECTED); routeEvCount is the number of used routeEv
  // ring slots (0..16). All are non-negative safe integers by default; the
  // explicit upper bounds live in CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES.
  'sdkInt',
  'scoLastStateAt', 'scoConnectingAt', 'scoConnectedAt', 'scoDisconnectedAt', 'scoErrorAt',
  'scoConnectingCount', 'scoConnectedCount', 'scoDisconnectedCount', 'scoErrorCount',
  'scoLastState', 'routeEvCount',
  // First-playback gate (bluetooth targets only): how long playback waited for
  // the bluetooth route to really take effect, and whether the bounded wait
  // timed out. playbackGateWaitedMs is 0 when no wait happened (non-bluetooth
  // target or route already effective); playbackGateTimedOut is 0/1.
  'playbackGateWaitedMs', 'playbackGateTimedOut',
  // Output-route state at attach: may legitimately be -1 (unknown / read
  // error / no routed device). commDeviceType/outputRoutedDeviceType/Id have
  // only a -1 lower bound; the 0/1 flags are explicitly capped at -1..1 by
  // CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES.
  'btCandidateAtAttach', 'speakerphoneOn', 'isBluetoothScoOn',
  'commDeviceType', 'outputRoutedDeviceType', 'outputRoutedDeviceId',
  // fix-loud-volume: playback gain / stream volume / source PCM level
  // evidence. All are non-negative safe integers by default; the volume and
  // volumeMax pairs may legitimately be -1 (read failure / unknown), and the
  // permille / peak / rms counters carry explicit upper bounds in
  // CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES.
  'playbackTrackGainPermille', 'playbackPcmGainPermille', 'playbackGainCapPermille',
  'playbackVoiceCallVolume', 'playbackVoiceCallVolumeMax',
  'playbackMusicVolume', 'playbackMusicVolumeMax',
  'playbackScoVolume', 'playbackScoVolumeMax',
  'playbackPcmPeakLast', 'playbackPcmRmsLast', 'playbackPcmClipPermilleLast',
  'playbackPcmPeakMax', 'playbackPcmClipPermilleMax',
  'playbackUsageSwitches',
  // fix-playback-review: expected vs actually built playback usage, the
  // persisted headset A/B experiment state, and real-output consistency
  // evidence. All are non-negative safe integers by default except
  // playbackUsageOutputMismatchOutputType (-1 = no mismatch yet); the enums /
  // flags carry explicit upper bounds in
  // CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES.
  'playbackExpectedUsage', 'playbackHeadsetExpectedUsage',
  'playbackUsageBuiltMask', 'playbackHeadsetExperiment', 'playbackHeadsetExperimentStatus',
  'playbackUsageOutputMismatchCount', 'playbackUsageOutputMismatchUsage',
  'playbackUsageOutputMismatchOutputType',
  // Retained-ness of the sampled output route / audio mode: 1 = the reported
  // value was sampled earlier and is being retained (no live track / mode
  // already restored at snapshot time), 0 = freshly sampled or never sampled.
  'outputRoutedRetained', 'audioModeRetained',
] as const;
/** May legitimately be -1 (platform does not expose / no rebuild yet / no routed device). */
const CLIENT_DIAGNOSTICS_CAPTURE_MINUS_ONE_KEYS: ReadonlySet<string> = new Set([
  'overrunCount', 'startToFirstFrameMs', 'lastRebuildGapMs',
  'routedDeviceType', 'routedDeviceId', 'audioMode', 'aecSessionId', 'scoBandwidth',
  'btCandidateAtAttach', 'speakerphoneOn', 'isBluetoothScoOn',
  'commDeviceType', 'outputRoutedDeviceType', 'outputRoutedDeviceId',
  // Stream volume indices are 0 for a real mute, so -1 can only mean
  // "read failed / unknown".
  'playbackVoiceCallVolume', 'playbackVoiceCallVolumeMax',
  'playbackMusicVolume', 'playbackMusicVolumeMax',
  'playbackScoVolume', 'playbackScoVolumeMax',
  // App-side gain evidence is -1 while no playback track exists (never 0:
  // 0 would read as "muted"). Range is -1..1000 via the max override below.
  'playbackTrackGainPermille', 'playbackPcmGainPermille', 'playbackGainCapPermille',
  // AudioDeviceInfo.TYPE_* of the last usage/output mismatch (-1 = none yet).
  'playbackUsageOutputMismatchOutputType',
]);
/**
 * Output-route diagnostics: explicit inclusive UPPER bounds for capture
 * counters that are enums/flags. Anything above the bound (or below its
 * lower bound: -1 for the flags, 0 otherwise) drops ONLY that field.
 *  - scoLastState: 0..4 (none/ERROR/DISCONNECTED/CONNECTING/CONNECTED)
 *  - routeEvCount: 0..16 (routeEv0..routeEv15 ring capacity)
 *  - btCandidateAtAttach / speakerphoneOn / isBluetoothScoOn: -1..1
 *    (-1 unknown/read error, 0 off, 1 on).
 *  - playback*Permille*: 0..1000 (gain x 1000 / clipped-sample ratio x 1000)
 *  - playbackPcmPeak* / playbackPcmRmsLast: 0..32768 (PCM16 absolute value)
 *  - playbackExpectedUsage / playbackHeadsetExpectedUsage /
 *    playbackUsageOutputMismatchUsage: 0..2 (0 unknown/none, 1 media, 2 voice)
 *  - playbackUsageBuiltMask: 0..3 (bit0 media, bit1 voice-communication)
 *  - playbackHeadsetExperiment: 0..1 (0 = variant A, 1 = variant B)
 *  - playbackHeadsetExperimentStatus: 0..3 (1 = read failed, 2 = commit failed)
 *  - outputRoutedRetained / audioModeRetained: 0..1
 */
const CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES: Readonly<Record<string, number>> = Object.freeze({
  scoLastState: 4,
  routeEvCount: 16,
  btCandidateAtAttach: 1,
  speakerphoneOn: 1,
  isBluetoothScoOn: 1,
  playbackGateTimedOut: 1,
  playbackTrackGainPermille: 1000,
  playbackPcmGainPermille: 1000,
  playbackGainCapPermille: 1000,
  playbackPcmClipPermilleLast: 1000,
  playbackPcmClipPermilleMax: 1000,
  playbackPcmPeakLast: 32768,
  playbackPcmPeakMax: 32768,
  playbackPcmRmsLast: 32768,
  playbackExpectedUsage: 2,
  playbackHeadsetExpectedUsage: 2,
  playbackUsageBuiltMask: 3,
  playbackHeadsetExperiment: 1,
  playbackHeadsetExperimentStatus: 3,
  playbackUsageOutputMismatchUsage: 2,
  outputRoutedRetained: 1,
  audioModeRetained: 1,
});
/** Optional ASCII summary of the most recent capture rebuild (empty string = none). */
const CLIENT_DIAGNOSTICS_MAX_REBUILD_REASON_CHARS = 96;
/**
 * Optional stable-ASCII capture diagnostics (empty string = none; never device
 * names): the most recent rebuild summary plus the Bluetooth-route notice code
 * (`micNotice`, e.g. "bt-sco-route-failed") and failure reason
 * (`routeFailReason`, e.g. "sco-timeout-1") and the per-call failure history
 * (`lastRouteFailure`, e.g. "sco-timeout-1-of-3"), which survives a later
 * successful ready while `routeFailReason` is cleared. Validated exactly like
 * lastRebuildReason; an invalid value drops only that field.
 */
const CLIENT_DIAGNOSTICS_CAPTURE_ASCII_KEYS = [
  'lastRebuildReason', 'micNotice', 'routeFailReason', 'lastRouteFailure',
  // Output-route diagnostics: app version (e.g. "0.0.1") and the 16-slot
  // route-event ring, old -> new (unused slots are ""). Same printable-ASCII
  // <=96 contract as the keys above; an invalid value drops only that field.
  'appVersion',
  'routeEv0', 'routeEv1', 'routeEv2', 'routeEv3', 'routeEv4', 'routeEv5', 'routeEv6', 'routeEv7',
  'routeEv8', 'routeEv9', 'routeEv10', 'routeEv11', 'routeEv12', 'routeEv13', 'routeEv14', 'routeEv15',
] as const;
/**
 * Output-route diagnostics: attach-time branch enum. Empty string = unknown.
 * Any value outside this set drops only the attachBranch field.
 *
 * `pending` = only a bluetooth candidate exists / SCO is not ready yet;
 * `connected` = a real SCO CONNECTED broadcast (or an AudioRecord routed
 * match) was seen for this attempt. The former `bluetooth-ready` value was
 * removed because it also fired when the SCO input merely appeared in the
 * inventory, which is NOT a connected route.
 */
const CLIENT_DIAGNOSTICS_ATTACH_BRANCH_VALUES: ReadonlySet<string> = new Set([
  '', 'pending', 'connected', 'builtin', 'other', 'none',
]);
/**
 * First-playback gate reason enum (empty string = no wait happened). Anything
 * outside this set drops only the playbackGateReason field.
 */
const CLIENT_DIAGNOSTICS_PLAYBACK_GATE_REASONS: ReadonlySet<string> = new Set([
  '', 'bt-route-pending', 'bt-route-ready', 'bt-output-routed', 'bt-route-fallback', 'timeout',
  // Ready evidence seen but still inside the short settle window (250ms), and
  // "temporarily fell back to a non-bluetooth route while the bluetooth key
  // still has retry budget / a cooldown retry is scheduled" — both keep the
  // first playback held instead of releasing it immediately.
  'bt-route-settling', 'bt-retry-wait',
]);
/**
 * N1: `lastRebuildGapMs` is the legacy signed gap field. Older Android clients
 * report the raw capture gap, where a NEGATIVE value is a make-before-break
 * OVERLAP (new stream's first frame earlier than the old stream's tail end;
 * routinely well below -1, observed -25). Treating anything below -1 as
 * invalid used to drop the ENTIRE client-diagnostics frame, silencing every
 * later snapshot exactly when the evidence mattered. The gateway accepts
 * -60000..∞ for backward compatibility. Updated clients report only a
 * positive real gap here, normalize non-positive values to -1, and send the
 * overlap duration separately as non-negative `lastRebuildOverlapMs` (0 when
 * there is none). An out-of-range value only drops this one field, never the
 * frame.
 */
const CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN = -60_000;
const CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN_OVERRIDES: Readonly<Record<string, number>> = Object.freeze({
  lastRebuildGapMs: CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN,
});

/**
 * H7/N1 whitelist/limit validation: keep only known safe-integer counters that
 * satisfy their own bounds (mostly non-negative; a few may be -1; the legacy
 * `lastRebuildGapMs` may be as low as -60000; enum/flag fields also have an
 * explicit inclusive upper bound via `maxOverrides`). Each known field is
 * validated INDEPENDENTLY: an invalid/out-of-range field is dropped on its
 * own (and reported in `dropped`) while every other valid counter is kept, so
 * one bad number can never discard the rest of the incident evidence. Unknown
 * extra fields are dropped silently.
 */
interface SanitizedClientCounterGroup {
  values: Record<string, number>;
  dropped: string[];
}

function sanitizeClientCounterGroup(
  raw: Record<string, unknown>,
  keys: readonly string[],
  minusOneKeys: ReadonlySet<string>,
  minOverrides: Readonly<Record<string, number>> = {},
  maxOverrides: Readonly<Record<string, number>> = {},
): SanitizedClientCounterGroup {
  const values: Record<string, number> = {};
  const dropped: string[] = [];
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    const min = Object.hasOwn(minOverrides, key)
      ? minOverrides[key] as number
      : (minusOneKeys.has(key) ? -1 : 0);
    const max = Object.hasOwn(maxOverrides, key) ? maxOverrides[key] as number : Number.POSITIVE_INFINITY;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      dropped.push(key);
      continue;
    }
    values[key] = value;
  }
  return { values, dropped };
}

/**
 * RMS of the PCM16LE samples (full scale 32768). Never throws for odd/empty
 * buffers (those are rejected by validation before this runs); never allocates.
 */
function pcm16Rms(pcm: Buffer): number {
  const usable = pcm.length - (pcm.length % 2);
  if (usable <= 0) return 0;
  let sumSquares = 0;
  for (let offset = 0; offset < usable; offset += 2) {
    const sample = pcm.readInt16LE(offset);
    sumSquares += sample * sample;
  }
  const samples = usable / 2;
  return Math.sqrt(sumSquares / samples);
}

/** Peak absolute PCM16 sample of the frame (diagnostics: crest factor). */
function pcm16Peak(pcm: Buffer): number {
  const usable = pcm.length - (pcm.length % 2);
  let peak = 0;
  for (let offset = 0; offset < usable; offset += 2) {
    const sample = pcm.readInt16LE(offset);
    const magnitude = sample < 0 ? -sample : sample;
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}

/** Defaults for gateway tuning. Only `port` is part of PluginSettings.gateway. */
export const GATEWAY_DEFAULTS = {
  port: 17862,
  /** ws.bufferedAmount high-water mark above which pending audio is shed. */
  audioBackpressureBytes: 4 * 1024 * 1024,
  /** Maximum number of unsent audio chunks kept per connection while congested. */
  maxQueuedAudioChunks: 64,
  /** Maximum number of unsent audioEnd frames kept per connection while congested. */
  maxQueuedAudioEndFrames: 32,
  /** Maximum total bytes of queued downstream frames kept per connection. */
  maxQueuedAudioBytes: 512 * 1024,
  /** ws.bufferedAmount high-water mark above which droppable control frames are shed. */
  controlBackpressureBytes: 1024 * 1024,
  /** Hard per-connection outbound buffer limit; above it the socket is closed as a slow consumer. */
  maxOutboundBytesPerConnection: 16 * 1024 * 1024,
  /** Short-lived token-verification cache TTL (only used with a revocation-aware store). */
  tokenVerifyCacheMs: 5_000,
  /** Failed auth attempts allowed per source address within the window before throttling. */
  authFailureLimit: 30,
  /** Sliding window for counting auth failures per source address (ms). */
  authFailureWindowMs: 10_000,
  /** How long a source address is throttled after exceeding the failure budget (ms). */
  authFailureCooldownMs: 10_000,
  /** How often established sockets re-verify their token (ms). */
  tokenRecheckIntervalMs: 30_000,
  /** Token-authenticated socket with no inbound frame for this long is dead (ms). */
  tokenIdleTimeoutMs: 45_000,
  /** How often token liveness + stale-duplicate checks run (ms). */
  tokenLivenessSweepMs: 2_000,
  /**
   * M1: older same-token/same-address socket silent at least this long is dead
   * and retired when a newer one opens (ms). 5 s = 2.5x the 2 s
   * client-diagnostics heartbeat an idle/muted Android connection still sends
   * (plus its 10 s application ping), so a live socket that is merely quiet
   * never reaches this threshold.
   */
  tokenSupersedeIdleMs: 5_000,
  /**
   * M1/M2: a quiet older same-token socket below `tokenSupersedeIdleMs` is
   * probed with a WebSocket protocol ping; no pong within this timeout proves
   * the TCP path is half-open and retires it (ms). Bounds the reconnect overlap
   * window by ~this value instead of the heartbeat grace period. 0 disables
   * probing (only the silent threshold applies).
   */
  tokenLivenessProbeTimeoutMs: 600,
  /** Minimum gap between per-message token re-checks on a connection (ms). */
  inboundTokenCheckIntervalMs: 1_000,
  /** Maximum accepted WebSocket message size (bytes). */
  maxWsPayloadBytes: 256 * 1024,
  /** Body limits for HTTP POST requests (bytes). */
  credentialsBodyLimitBytes: 64 * 1024,
  bodyLimitBytes: 1024 * 1024,
  /** How long dispose waits for WS close handshakes before terminating. */
  disposeGraceMs: 250,
} as const;

// ---------------------------------------------------------------------------
// Loopback audio tickets (A4 desktop local audio)
// ---------------------------------------------------------------------------
//
// Short-lived, single-use tickets for the desktop (same-machine) browser. The
// Web UI runs on the owner's machine but talks to the plugin gateway over a
// browser WebSocket, which cannot carry the long-lived gateway Bearer token
// (and the owner should never have to paste one into the desktop). Instead the
// owner-only RPC control plane mints a ticket (src/rpc.ts `audio.ticket`); the
// browser presents it in the WS handshake and the gateway accepts it ONLY when
// the TCP peer is loopback. Remote clients (Tailscale / LAN) still have to use
// a real Bearer token and can never redeem a ticket.
//
// The store lives in process memory only: 32 random bytes, TTL 60 s, consumed
// on first successful use, and never persisted or logged. It is defined here
// (not imported from a sibling module) so this file stays importable by Node's
// type stripping without any relative runtime imports; `audio-tickets.ts`
// re-exports it for callers that prefer the focused module name.

/** Tickets are valid for 60 seconds after issuance. */
export const AUDIO_TICKET_TTL_MS = 60_000;

/** Hard cap on concurrent unexpired tickets (oldest are pruned first). */
const AUDIO_TICKET_MAX_PENDING = 256;

export interface AudioTicketGrant {
  /** Opaque high-entropy ticket (`mlga_` prefix + base64url). */
  readonly ticket: string;
  /** Epoch milliseconds after which the ticket is rejected. */
  readonly expiresAt: number;
  /** Total lifetime in milliseconds (always the configured TTL). */
  readonly ttlMs: number;
}

export type AudioTicketConsumeResult =
  | { readonly ok: true; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: 'not-loopback' | 'invalid' | 'expired' };

export interface AudioTicketStoreOptions {
  /** Ticket lifetime in ms (default {@link AUDIO_TICKET_TTL_MS}); clamped to 1000..600000. */
  ttlMs?: number;
  /** Injectable clock for tests (default `Date.now`). */
  now?: () => number;
  /** Maximum number of pending tickets kept in memory (default 256). */
  maxPending?: number;
}

export class AudioTicketStore {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxPending: number;

  constructor(options: AudioTicketStoreOptions = {}) {
    const rawTtl = options.ttlMs;
    this.ttlMs = typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl >= 1000 && rawTtl <= 600_000
      ? Math.floor(rawTtl)
      : AUDIO_TICKET_TTL_MS;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    const rawMax = options.maxPending;
    this.maxPending = typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 100_000
      ? rawMax
      : AUDIO_TICKET_MAX_PENDING;
  }

  /** Number of tickets currently held in memory (expired ones may still be counted until the next prune). */
  get size(): number {
    return this.entries.size;
  }

  /** The lifetime applied to newly issued tickets. */
  get lifetimeMs(): number {
    return this.ttlMs;
  }

  /** Drop expired tickets. */
  prune(): void {
    const current = this.now();
    for (const [ticket, expiresAt] of this.entries) {
      if (current >= expiresAt) this.entries.delete(ticket);
    }
  }

  /** Mint a new single-use ticket. */
  issue(): AudioTicketGrant {
    this.prune();
    while (this.entries.size >= this.maxPending) {
      const oldest = this.entries.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.entries.delete(oldest);
    }
    let ticket = '';
    do {
      ticket = `mlga_${randomBytes(32).toString('base64url')}`;
    } while (this.entries.has(ticket));
    const expiresAt = this.now() + this.ttlMs;
    this.entries.set(ticket, expiresAt);
    return { ticket, expiresAt, ttlMs: this.ttlMs };
  }

  /**
   * Redeem a ticket. Only loopback peers may do so: a non-loopback attempt is
   * rejected WITHOUT consuming the ticket (a leaked ticket cannot be burned by
   * a remote peer). Any ticket presented by loopback is removed on the first
   * attempt, whether it was valid, already used, or expired.
   */
  consume(ticket: unknown, options: { loopback: boolean }): AudioTicketConsumeResult {
    if (options === null || typeof options !== 'object' || options.loopback !== true) {
      return { ok: false, reason: 'not-loopback' };
    }
    if (typeof ticket !== 'string' || ticket.length === 0) return { ok: false, reason: 'invalid' };
    const expiresAt = this.entries.get(ticket);
    if (expiresAt === undefined) return { ok: false, reason: 'invalid' };
    this.entries.delete(ticket);
    if (this.now() >= expiresAt) return { ok: false, reason: 'expired' };
    return { ok: true, expiresAt };
  }

  /** Forget every pending ticket (plugin unload / tests). */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * Process-wide default store shared by the RPC control plane (which mints
 * tickets through `audio.ticket`) and the gateway (which redeems them). A
 * dedicated instance can be injected in both places for tests.
 */
export const defaultAudioTicketStore = new AudioTicketStore();

/** Mint a ticket from `store` (defaults to the process-wide store). */
export function issueAudioTicket(store: AudioTicketStore = defaultAudioTicketStore): AudioTicketGrant {
  return store.issue();
}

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

function emptyUplinkRejected(): GatewayUplinkRejected {
  return {
    seqNonInt: 0,
    seqNotIncreasing: 0,
    badBase64: 0,
    invalidLength: 0,
    empty: 0,
    oversized: 0,
    tokenCheckError: 0,
    closedOrDisposed: 0,
  };
}

function emptyUplinkHostResults(): GatewayUplinkHostResults {
  return { accepted: 0, rejected: 0, rejectedByReason: {}, threw: 0, unknown: 0 };
}

function emptyUplinkCounters(): GatewayUplinkCounters {
  return {
    received: 0,
    accepted: 0,
    forwardedToHost: 0,
    droppedByMute: 0,
    droppedByArbitration: 0,
    bytes: 0,
    rejected: emptyUplinkRejected(),
    gaps: { gapsCount: 0, missingFrames: 0, maxGap: 0, lastGapAt: null },
    host: emptyUplinkHostResults(),
  };
}

function cloneUplinkCounters(source: GatewayUplinkCounters): GatewayUplinkCounters {
  return {
    received: source.received,
    accepted: source.accepted,
    forwardedToHost: source.forwardedToHost,
    droppedByMute: source.droppedByMute,
    droppedByArbitration: source.droppedByArbitration,
    bytes: source.bytes,
    rejected: { ...source.rejected },
    gaps: { ...source.gaps },
    host: {
      accepted: source.host.accepted,
      rejected: source.host.rejected,
      rejectedByReason: { ...source.host.rejectedByReason },
      threw: source.host.threw,
      unknown: source.host.unknown,
    },
  };
}

// ---------------------------------------------------------------------------
// Small validation / normalization helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

function assertInteger(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}`);
  }
  return value;
}

function numberOption(value: number | undefined, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  return assertInteger(value, name, min, max);
}

/**
 * Canonicalize an IP address for allowlist comparison:
 * strip brackets/zone, lowercase, normalize IPv6, map IPv4-mapped IPv6
 * (::ffff:a.b.c.d) to dotted IPv4. Returns trimmed lowercase input when not an IP.
 */
function normalizeIp(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (net.isIPv4(value)) return value;
  if (net.isIPv6(value)) {
    let canonical = value;
    try {
      canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    } catch {
      canonical = value;
    }
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
    if (mapped) {
      const hi = Number.parseInt(mapped[1] as string, 16);
      const lo = Number.parseInt(mapped[2] as string, 16);
      return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    }
    return canonical;
  }
  return value;
}

/** True for the Tailscale IPv4 CGNAT range 100.64.0.0/10. */
function isTailscaleIpv4(normalized: string): boolean {
  if (!net.isIPv4(normalized)) return false;
  const parts = normalized.split('.');
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

/** True for the Tailscale IPv6 prefix fd7a:115c:a1e0::/48. */
function isTailscaleIpv6(normalized: string): boolean {
  if (!net.isIPv6(normalized)) return false;
  const hextets = normalized.split(':').slice(0, 3).map((part) => part.padStart(4, '0'));
  return hextets.length === 3 && hextets[0] === 'fd7a' && hextets[1] === '115c' && hextets[2] === 'a1e0';
}

/** Loopback (127.0.0.0/8, ::1) — accepted only when `allowTestAddresses` is on. */
function isLoopbackAddress(normalized: string): boolean {
  if (net.isIPv4(normalized)) return normalized.startsWith('127.');
  return normalized === '::1';
}

/**
 * Validate the explicit Tailscale bind address. Production only accepts the
 * Tailscale address ranges (CGNAT 100.64.0.0/10 or fd7a:115c:a1e0::/48):
 * public and LAN addresses are rejected so a misconfiguration can never expose
 * the gateway on a routable interface. `allowTestAddresses` (default false)
 * additionally permits loopback addresses for tests.
 */
function validateTailscaleAddress(raw: unknown, allowTestAddresses = false): string {
  if (typeof raw !== 'string') {
    throw new TypeError('tailscaleAddress must be an explicit IP address when tailscaleEnabled is true');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new TypeError('tailscaleAddress must be an explicit IP address when tailscaleEnabled is true');
  }
  if (net.isIP(trimmed) === 0) {
    throw new TypeError('tailscaleAddress must be an IP literal (for example 100.x.y.z or a Tailscale IPv6 address)');
  }
  const normalized = normalizeIp(trimmed);
  if (normalized === '0.0.0.0' || normalized === '::') {
    throw new RangeError('tailscaleAddress must not be a wildcard address (0.0.0.0 / ::), the gateway never binds all interfaces');
  }
  if (isTailscaleIpv4(normalized) || isTailscaleIpv6(normalized)) return trimmed;
  if (allowTestAddresses && isLoopbackAddress(normalized)) return trimmed;
  throw new RangeError(
    'tailscaleAddress must be a Tailscale address in 100.64.0.0/10 or fd7a:115c:a1e0::/48; public and LAN addresses are rejected',
  );
}

function parseBearerHeader(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const match = /^Bearer[ \t]+([^\s]+)[ \t]*$/i.exec(value.trim());
  return match && typeof match[1] === 'string' && match[1].length > 0 ? match[1] : null;
}

/**
 * WS token candidates. The Authorization header takes precedence; when it is
 * absent, `Sec-WebSocket-Protocol` entries `bearer.<token>` (or a bare token
 * entry) are used as the browser fallback. The token is never read from a URL.
 */
function wsTokenCandidates(req: IncomingMessage): string[] {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.trim().length > 0) {
    const token = parseBearerHeader(authorization);
    return token === null ? [] : [token];
  }
  const header = req.headers['sec-websocket-protocol'];
  if (typeof header !== 'string' || header.length === 0) return [];
  const candidates: string[] = [];
  for (const rawEntry of header.split(',')) {
    const entry = rawEntry.trim();
    if (entry.length === 0 || entry === WS_SUBPROTOCOL) continue;
    if (entry.toLowerCase().startsWith(TICKET_SUBPROTOCOL_PREFIX)) continue;
    if (entry.toLowerCase().startsWith(BEARER_SUBPROTOCOL_PREFIX)) {
      const token = entry.slice(BEARER_SUBPROTOCOL_PREFIX.length);
      if (token.length > 0) candidates.push(token);
    } else {
      candidates.push(entry);
    }
  }
  return candidates;
}

/**
 * Loopback audio-ticket candidates. A ticket is accepted only from a loopback
 * peer (see processUpgrade) and may be presented either as a
 * `Sec-WebSocket-Protocol: ticket.<ticket>` entry (the browser fallback, since
 * WebSocket cannot set Authorization) or as the `?ticket=` query parameter.
 */
function wsTicketCandidates(req: IncomingMessage, url: URL): string[] {
  const candidates: string[] = [];
  const query = url.searchParams.get(TICKET_QUERY_PARAM);
  if (query !== null && query.length > 0) candidates.push(query);
  const header = req.headers['sec-websocket-protocol'];
  if (typeof header === 'string' && header.length > 0) {
    for (const rawEntry of header.split(',')) {
      const entry = rawEntry.trim();
      if (!entry.toLowerCase().startsWith(TICKET_SUBPROTOCOL_PREFIX)) continue;
      const ticket = entry.slice(TICKET_SUBPROTOCOL_PREFIX.length);
      if (ticket.length > 0 && !candidates.includes(ticket)) candidates.push(ticket);
    }
  }
  return candidates;
}

function parseUrl(target: string | undefined): URL | null {
  try {
    return new URL(target ?? '/', 'http://gateway.invalid');
  } catch {
    return null;
  }
}

/**
 * Whitelist-normalize a host credential-reminder notice before it is sent over
 * the gateway. Only the fixed reminder metadata is forwarded; the reminder
 * never contains a credential value, and the reason is bounded again here.
 */
function sanitizeCredentialNotice(value: unknown): CredentialRequestNotice | null {
  if (!isRecord(value)) return null;
  const requestId = typeof value.requestId === 'string' ? value.requestId.trim() : '';
  const ref = typeof value.ref === 'string' ? value.ref.trim() : '';
  if (requestId.length === 0 || requestId.length > 200) return null;
  if (ref.length === 0 || ref.length > 128) return null;
  const reason = typeof value.reason === 'string' ? value.reason.slice(0, 500) : '';
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  const lastRequestedAt = typeof value.lastRequestedAt === 'number' && Number.isFinite(value.lastRequestedAt)
    ? value.lastRequestedAt
    : createdAt;
  const notifyCount = typeof value.notifyCount === 'number' && Number.isFinite(value.notifyCount) && value.notifyCount >= 0
    ? Math.floor(value.notifyCount)
    : 0;
  const rawCaller = isRecord(value.caller) ? value.caller : {};
  const caller: { agentId?: string; sessionId?: string; callId?: string; rootCallId?: string } = {};
  for (const key of ['agentId', 'sessionId', 'callId', 'rootCallId'] as const) {
    const entry = rawCaller[key];
    if (typeof entry === 'string' && entry.length > 0) caller[key] = entry.slice(0, 200);
  }
  return { requestId, ref, reason, createdAt, lastRequestedAt, notifyCount, caller };
}

/** Decode strict, canonical base64; rejects whitespace, bad padding and non-canonical tails. */
function decodeCanonicalBase64(data: string): Buffer | null {
  if (data.length === 0 || data.length > MAX_AUDIO_BASE64_CHARS || data.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  let pcm: Buffer;
  try {
    pcm = Buffer.from(data, 'base64');
  } catch {
    return null;
  }
  if (pcm.toString('base64') !== data) return null;
  return pcm;
}

function parseInteractionAnswer(value: Record<string, unknown>): InteractionAnswer | string {
  // Canonical form carries `kind`; for convenience the gateway also infers it
  // from `answers` / `outcome` when the client omitted it. An explicit `kind`
  // is always honoured and mismatches are rejected.
  const kind = value.kind !== undefined
    ? value.kind
    : ('answers' in value ? 'question' : (('outcome' in value || 'decision' in value || 'remember' in value) ? 'approval' : undefined));
  if (kind === 'question') {
    if (!Array.isArray(value.answers)) return 'question 应答必须包含 answers 数组';
    const answers: QuestionAnswer[] = [];
    for (let index = 0; index < value.answers.length; index++) {
      const raw: unknown = value.answers[index];
      if (!isRecord(raw)) return `answers[${index}] 必须是对象`;
      if (typeof raw.id !== 'string' || raw.id.length === 0) return `answers[${index}].id 必须是非空字符串`;
      if (!Array.isArray(raw.selected) || raw.selected.some((item) => typeof item !== 'string')) {
        return `answers[${index}].selected 必须是字符串数组`;
      }
      if (raw.custom !== undefined && typeof raw.custom !== 'string') return `answers[${index}].custom 必须是字符串`;
      const entry: { id: string; selected: string[]; custom?: string } = {
        id: raw.id,
        selected: [...(raw.selected as string[])],
      };
      if (typeof raw.custom === 'string') entry.custom = raw.custom;
      answers.push(entry);
    }
    return { kind: 'question', answers };
  }
  if (kind === 'approval') {
    const outcome = value.outcome;
    const decision = value.decision;
    const remember = value.remember;
    const hasOutcome = outcome === 'allowed-once' || outcome === 'rejected';
    if (outcome !== undefined && !hasOutcome) {
      return 'approval 应答的 outcome 必须为 allowed-once 或 rejected';
    }
    if (decision !== undefined && (typeof decision !== 'string' || decision.length === 0 || decision.length > 64)) {
      return 'approval 应答的 decision 必须是 1..64 字符的字符串';
    }
    if (remember !== undefined && typeof remember !== 'boolean') {
      return 'approval 应答的 remember 必须是布尔值';
    }
    if (!hasOutcome && typeof decision !== 'string') {
      return 'approval 应答必须包含 outcome（allowed-once/rejected）或 decision';
    }
    // Pass `remember`/`decision` through untouched: the Host maps them onto the
    // intent labels and remains the authority on what is acceptable.
    const answer: { kind: 'approval'; outcome?: 'allowed-once' | 'rejected'; remember?: boolean; decision?: string } = {
      kind: 'approval',
    };
    if (hasOutcome) answer.outcome = outcome;
    if (typeof decision === 'string') answer.decision = decision;
    if (typeof remember === 'boolean') answer.remember = remember;
    return answer;
  }
  return 'kind 必须为 question 或 approval';
}

/**
 * Turn a host credential error into a safe response: the submitted secret is
 * always scrubbed from the message and never appears in any field.
 */
function describeCredentialError(error: unknown, secret: string): { status: number; code: string; message: string } {
  let status = 500;
  let code = 'credential-save-failed';
  let message = '凭据保存失败';
  if (isRecord(error)) {
    if (typeof error.code === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(error.code)) {
      code = error.code;
      status = 400;
      if (typeof error.message === 'string' && error.message.length > 0) message = error.message.slice(0, 300);
    }
  }
  if (secret.length > 0) message = message.split(secret).join('***');
  return { status, code, message };
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Clips a host-side call-control error message for the 502 envelope and masks
 * anything shaped like a gateway access token. Call control errors carry
 * configuration hints (e.g. missing MOSS key), never audio or credentials.
 */
function sanitizeHostControlMessage(detail: string, fallback: string): string {
  const cleaned = detail.replace(/mlg_[A-Za-z0-9_-]{8,}/g, 'mlg_***').trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.slice(0, 300);
}

/**
 * Read and parse a JSON request body with a hard byte limit. An empty body
 * resolves to `undefined` (only /control/interrupt accepts it).
 */
function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const declaredRaw = req.headers['content-length'];
    const declared = typeof declaredRaw === 'string' ? Number(declaredRaw) : Number.NaN;
    if (Number.isFinite(declared) && declared > limit) {
      try {
        req.resume();
      } catch {
        /* ignore */
      }
      reject(new HttpError(413, 'payload-too-large', `请求体超过 ${limit} 字节上限`));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (error: HttpError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        fail(new HttpError(413, 'payload-too-large', `请求体超过 ${limit} 字节上限`));
        try {
          req.resume();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim().length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new HttpError(400, 'invalid-json', '请求体不是合法 JSON'));
      }
    };
    const onError = (): void => {
      fail(new HttpError(400, 'bad-request', '读取请求体失败'));
    };
    const onAborted = (): void => {
      fail(new HttpError(400, 'bad-request', '请求被中止'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/** Write a minimal HTTP error response on a raw upgrade socket (before 101). */
const HTTP_REASONS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
  429: 'Too Many Requests',
};

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ ok: false, error: { code, message } });
  const lines = [
    `HTTP/1.1 ${status} ${HTTP_REASONS[status] ?? 'Error'}`,
    'Connection: close',
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Cache-Control: no-store',
    'X-Content-Type-Options: nosniff',
  ];
  if (status === 401) lines.push('WWW-Authenticate: Bearer realm="moss-concertante"');
  lines.push('', '');
  try {
    socket.end(lines.join('\r\n') + body);
  } catch {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

function listenHttp(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('gateway listener reported no port'));
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      server.off('error', onError);
      server.off('listening', onListening);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Best-effort close of a freshly-bound server that must not be kept (disposed during start). */
function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      server.close(() => done());
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
    } catch {
      done();
    }
    const timer = setTimeout(done, 500);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Internal connection / listener records
// ---------------------------------------------------------------------------

interface PendingAudioEntry {
  readonly kind: 'audio' | 'audioEnd';
  readonly frame: string;
  /** Frame size in characters (the frame is ASCII JSON + base64, so ~= bytes). */
  readonly bytes: number;
  /**
   * Run id for audio entries (used to attribute backpressure drops to a run)
   * and for audioEnd entries (used to coalesce duplicate ends of the same run).
   */
  readonly runId?: string;
  /**
   * H-1: set on the audio entry that closes a `response.audio.done` scope
   * (`scopeEnd:true`). At send time the gateway injects the per-connection M-4
   * `dropped` count accumulated for that run (if > 0) so the client learns
   * about lost chunks on the non-terminal scope signal itself. Materialized
   * lazily so the count reflects every shed that happened while it was queued.
   */
  readonly scopeEndRunId?: string;
}

/** One voice frame retained as H2/B confirmation evidence. Values only, never audio. */
interface VoiceChallengeFrame {
  readonly at: number;
  readonly audioMs: number;
  readonly rms: number;
}

/** H2: accumulated voice evidence for a non-selected connection. */
interface VoiceChallenge {
  /**
   * Wall-clock arrival of the FIRST voice frame of this phrase. The sliding
   * evidence window never advances it (review L1): real audio from the phrase
   * onset must survive sparse-then-dense confirmation. Only the explicit M1
   * overlap trim of a gate-blocked challenger may move it forward.
   */
  startAt: number;
  lastAt: number;
  frames: number;
  /** Sum of actual PCM16 frame durations (ms); independent of delivery burstiness. */
  audioMs: number;
  rmsSum: number;
  /**
   * B: voice frames inside the sliding VOICE_CONFIRM_WINDOW_MS window. `frames`,
   * `audioMs`, `rmsSum` and `lastAt` are always derived from this list, so a
   * micro-pause no longer zeroes the challenge while stale frames age out.
   */
  evidence: VoiceChallengeFrame[];
  /**
   * M1: set once this confirmed challenge was rejected by the 1.15x energy
   * gate while its pre-roll still held frames that arrived before the
   * incumbent's latest voice frame (audio the Host already received from the
   * incumbent). Its pre-roll is then kept at a <=200 ms tail until handover.
   */
  prerollOverlapTrimmed: boolean;
}

/** One real (never synthesized) PCM16 frame held for pre-roll hand-off. */
interface UplinkPrerollFrame {
  readonly pcm: Buffer;
  readonly at: number;
  readonly durationMs: number;
  readonly voice: boolean;
}

/**
 * Per-connection opening voice summary (first <=2 s / <=60 analysed frames).
 * Numeric/timestamps only: no audio, device name or token. Reset with the
 * connection's voice state (new call, explicit/global mute, unmute, reassign).
 */
interface VoiceSummaryState {
  firstFrameAt: number | null;
  frames: number;
  rmsSum: number;
  rmsSumSq: number;
  rmsMin: number | null;
  rmsMax: number | null;
  voiceFrames: number;
  firstVoiceAt: number | null;
  steadyEverSetAt: number | null;
  steadySetCount: number;
  steadyClearCount: number;
}

function emptyVoiceSummary(): VoiceSummaryState {
  return {
    firstFrameAt: null,
    frames: 0,
    rmsSum: 0,
    rmsSumSq: 0,
    rmsMin: null,
    rmsMax: null,
    voiceFrames: 0,
    firstVoiceAt: null,
    steadyEverSetAt: null,
    steadySetCount: 0,
    steadyClearCount: 0,
  };
}

interface ClientConnection {
  /** Monotonic per-gateway connection id used in diagnostics snapshots. */
  readonly connId: number;
  readonly ws: WsLike;
  /** `token` = long-lived gateway Bearer token; `ticket` = loopback one-time audio ticket. */
  readonly authKind: 'token' | 'ticket';
  /** Presented gateway token ('' for ticket-authenticated loopback connections). */
  readonly token: string;
  /** sha256 of the presented token; matched against revocation notices. */
  readonly tokenHash: string;
  readonly remoteAddress: string;
  readonly openedAt: number;
  /**
   * Last wall-clock ms at which any valid inbound frame (audio, ping, mute,
   * receipts, client-diagnostics) arrived on this socket. Used only for the
   * token liveness timeout and stale-duplicate cleanup; never sent to clients.
   */
  lastInboundAt: number;
  /** Wall-clock ms of the last WebSocket protocol pong (TCP-path liveness proof; not an app frame). */
  lastLivenessProvedAt: number;
  /** In-flight liveness probe sent to decide whether this older token socket is half-open. */
  livenessProbe: { readonly timer: ReturnType<typeof setTimeout> } | null;
  /** Per-connection inbound uplink counters (received/accepted/forwarded/bytes/rejected/gaps/host results). */
  readonly uplink: GatewayUplinkCounters;
  /** Last accepted upstream audio seq (null before the first accepted frame). */
  lastSeq: number | null;
  /**
   * Per-connection EXPLICIT mute (WS `mute` frame). The effective mute is
   * `gateway.globalMuted || conn.muted`; a global mute/unmute never changes
   * this flag.
   */
  muted: boolean;
  /** Last wall-clock ms of an accepted, non-muted frame with voice energy (null = never). */
  lastVoiceAt: number | null;
  /** Wall-clock ms at which the current speech burst started (null = never / reset). */
  voiceOnsetAt: number | null;
  /** Adaptive per-connection noise-floor estimate (RMS of PCM16 samples). */
  noiseFloorRms: number;
  /** RMS of the most recently analysed unmuted frame (diagnostics only). */
  lastRms: number | null;
  /** Smoothed RMS of recent voice-energy frames (diagnostics + relative-energy arbitration). */
  speechRms: number | null;
  /** Number of frames classified as voice in the current call (diagnostics). */
  voiceFrames: number;
  /** A2/A3: RMS of every analysed unmuted frame in the recent dynamics window. */
  rmsHistory: number[];
  /** Actual audio duration (ms) of each rmsHistory entry (parallel array, same trim). */
  rmsHistoryAudioMs: number[];
  /** Wall-clock arrival (ms) of each rmsHistory entry (parallel array, same trim). */
  rmsHistoryAt: number[];
  /** fix-voice-detect-2: whole dynamics window is stationary (noise, whatever its level). */
  steadySignal: boolean;
  /** Wall-clock ms at which steadySignal became true (null while false). */
  steadySignalSince: number | null;
  /**
   * True once this connection produced real voice evidence with dynamics
   * (or sparse/high-confidence voice), never merely frames classified voice
   * during the dense stationary warm-up. A steady connection without this is
   * forwarded only as a filler and is not reported as the uplink source.
   */
  dynamicSpeechEver: boolean;
  /**
   * Sticky D marker: steadySignal was set while this connection had no real
   * dynamic voice evidence. Even after a later CV rebound clears steadySignal,
   * the connection stays a held filler (not the reported source) until real
   * dynamic voice evidence arrives or a confirmed challenger replaces it.
   */
  steadyWarmupOnly: boolean;
  /**
   * Leading voice-classified frames (history < 3) still awaiting a dynamics
   * verdict. If the next short window is dense stationary noise they are
   * rolled back out of voiceFrames/lastVoiceAt/challenge (warm-up residue is
   * not speech evidence).
   */
  warmupVoicePending: number;
  /** Opening <=2 s / <=60 frame numeric voice summary. */
  voiceSummary: VoiceSummaryState;
  /** Number of frames classified as noise (diagnostics: explains the voice ratio). */
  classifiedAsNoiseFrames: number;
  /** Standard deviation of rmsHistory (RMS units, diagnostics only). */
  lastRmsStdDev: number;
  /** Coefficient of variation (stddev / mean) of rmsHistory; low = stationary noise. */
  lastRmsCv: number;
  /** Peak/RMS ratio of the most recent frame (1 = constant-envelope tone, diagnostics). */
  lastCrestFactor: number;
  /** Classification and reason for the most recent analysed frame (numeric/enum only). */
  lastVoiceClass: 'voice' | 'noise' | 'none';
  lastNoiseReason: 'none' | 'belowAbsolute' | 'belowFloor' | 'steadySignal' | 'stationary';
  /** Wall-clock ms of the last non-voice frame that updated the noise-floor EMA (null = never). */
  noiseFloorUpdatedAt: number | null;
  /** Effective RMS threshold applied to the most recent frame: max(VOICE_MIN_RMS, floor*1.6). */
  voiceThresholdRms: number | null;
  /** H2: confirmation evidence while this connection is not the selected source. */
  challenge: VoiceChallenge | null;
  /** H1/H2: unforwarded real PCM16 frames kept for a short pre-roll hand-off. */
  preroll: UplinkPrerollFrame[];
  lastInboundTokenCheckAt: number;
  /** Last revocation epoch observed from the token store (null when unsupported). */
  lastSeenEpoch: number | null;
  readonly pending: PendingAudioEntry[];
  /**
   * M-4: audio chunks of a run dropped from this connection's queue since its
   * audioEnd was enqueued. Sent as `dropped` on the run's `audioEnd` frame so
   * the client does not claim a truthful `playedRun` for incomplete audio.
   */
  readonly droppedAudioByRun: Map<string, number>;
  /** Latest coalesced pong kept while the socket is congested (null = none). */
  pendingPong: { readonly t?: number } | null;
  /** True once this connection was closed as a slow consumer (diagnostics only). */
  slowClosed: boolean;
  closed: boolean;
  readonly closedPromise: Promise<void>;
  readonly resolveClosed: () => void;
  /** Serializes async inbound message processing so audio seq checks are ordered. */
  inboundChain: Promise<void>;
  flushTimer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
}

interface HttpListener {
  readonly address: string;
  readonly port: number;
  readonly server: http.Server;
}

// ---------------------------------------------------------------------------
// RemoteGateway
// ---------------------------------------------------------------------------

export class RemoteGateway {
  private readonly host: GatewayHostPort;
  private readonly tokens: TokenPort;
  private readonly audioTickets: AudioTicketStore;
  private readonly logger: GatewayLogger | undefined;
  private readonly configuredPort: number;
  private readonly tailscaleEnabled: boolean;
  private readonly tailscaleAddress: string | null;
  private readonly sourceAllowlist: ReadonlySet<string>;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly audioBackpressureBytes: number;
  private readonly maxQueuedAudioChunks: number;
  private readonly maxQueuedAudioEndFrames: number;
  private readonly maxQueuedAudioBytes: number;
  private readonly controlBackpressureBytes: number;
  private readonly maxOutboundBytesPerConnection: number;
  private readonly tokenVerifyCacheMs: number;
  private readonly authFailureLimit: number;
  private readonly authFailureWindowMs: number;
  private readonly authFailureCooldownMs: number;
  private readonly tokenRecheckIntervalMs: number;
  private readonly tokenIdleTimeoutMs: number;
  private readonly tokenLivenessSweepMs: number;
  private readonly tokenSupersedeIdleMs: number;
  private readonly tokenLivenessProbeTimeoutMs: number;
  private readonly inboundTokenCheckIntervalMs: number;
  private readonly maxWsPayloadBytes: number;
  private readonly disposeGraceMs: number;
  private readonly allowTestAddresses: boolean;
  /** Read-only voice activity SSE connections (`GET /events`, contract v1). */
  private readonly voiceEvents: GatewayVoiceEventStreams;

  private readonly conns = new Set<ClientConnection>();
  private readonly listeners: HttpListener[] = [];
  private readonly hostDisposers: Array<() => void> = [];
  private readonly resolvedSeen = new Set<string>();
  /** Credential reminders currently known to gateway clients (requestId -> ref/fingerprint/notice). */
  private readonly knownCredentialRequests = new Map<string, { ref: string; fingerprint: string; notice: CredentialRequestNotice }>();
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
  private readonly recentTranscripts: TranscriptLine[] = [];
  /** Parallel replay-buffer metadata (never sent on the wire): which entry is a live draft and for which run. */
  private readonly recentTranscriptMeta: Array<{ draft: boolean; runId?: string }> = [];
  /** Internal call id of the lines currently held in `recentTranscripts` (never sent on the wire). */
  private recentTranscriptsCallId: string | undefined;
  /** Short-lived token verification cache (sha256(token) -> outcome), only used with a revocation-aware store. */
  private readonly tokenCache = new Map<string, { result: 'valid' | 'invalid'; epoch: number | null; expiresAt: number }>();
  /** Per-source failed-auth counters used to throttle credential guessing from one address. */
  private readonly authFailures = new Map<string, { count: number; windowStart: number; blockedUntil: number }>();

  private wss: WsServerLike | null = null;
  private tailscaleActiveFlag = false;
  private starting: Promise<GatewayAddress[]> | null = null;
  /** Raw doStart() promise (never wrapped by the failing-start disposal handler). */
  private startRaw: Promise<GatewayAddress[]> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private recheckTimer: ReturnType<typeof setInterval> | null = null;
  /** Token liveness timeout + stale same-token duplicate cleanup sweep. */
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private rechecking = false;
  private boundPort: number | null = null;
  private droppedAudioChunks = 0;
  private sentAudioChunks = 0;
  private droppedAudioEndFrames = 0;
  private droppedControlFrames = 0;
  private closedSlowConsumers = 0;
  /** Cumulative gateway uplink counters for the current Host call (reset when a new call enters `connecting`). */
  private uplinkTotals: GatewayUplinkCounters = emptyUplinkCounters();
  /** Bounded snapshots of recently closed connections (open connections are read live from `conns`). */
  private readonly closedUplinks: GatewayUplinkConnectionDiagnostics[] = [];
  /** Current single audio source feeding MOSS (unique unmuted connection, or arbitration winner). */
  private selectedConn: ClientConnection | null = null;
  /**
   * D: a forwarding-selected connection whose only voice evidence came from the
   * dense stationary warm-up (never dynamic speech) and which has become a
   * steady signal. It keeps forwarding as a filler (no >=400 ms Host hole) but
   * is NOT reported as the uplink source to clients/diagnostics until real
   * dynamic speech returns or a confirmed challenger replaces it.
   */
  private steadyHeldConn: ClientConnection | null = null;
  /**
   * H4 global mute layer (legacy `call.mute` / `/control/mute`): gates every
   * current and future connection, independent of each connection's explicit mute.
   */
  private globalMuted = false;
  /** Arbitration switch summary for the current call (reset with uplink diagnostics). */
  private arbitrationSwitchCount = 0;
  private arbitrationLastSwitchAt: number | null = null;
  /** Bounded per-call ring of source-arbitration decisions (numeric/enums only). */
  private arbitrationEvents: GatewayArbitrationEvent[] = [];
  /** True when the host accepted the gateway mute bridge (explicit global mute via RPC). */
  private hostMuteBridgeInstalled = false;
  /** Trailing timer for the throttled host uplink-diagnostics report (M8). */
  private hostUplinkNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private hostUplinkLastNotifyAt = 0;
  private lastHostState: CallState | null = null;
  private connSeq = 0;

  constructor(options: RemoteGatewayOptions) {
    if (!isRecord(options)) throw new TypeError('RemoteGateway requires an options object');
    const host = options.host;
    const tokens = options.tokens;
    if (!host || typeof host !== 'object') throw new TypeError('RemoteGateway requires a host port (GatewayHostPort)');
    if (!tokens || typeof tokens !== 'object' || typeof tokens.verifyToken !== 'function') {
      throw new TypeError('RemoteGateway requires tokens.verifyToken');
    }
    this.host = host;
    this.tokens = tokens;
    this.audioTickets = options.audioTickets ?? defaultAudioTicketStore;
    if (typeof this.audioTickets?.consume !== 'function') {
      throw new TypeError('RemoteGateway requires audioTickets.consume');
    }
    this.logger = options.logger;
    this.configuredPort = options.port === undefined ? GATEWAY_DEFAULTS.port : assertInteger(options.port, 'port', 0, 65535);
    this.tailscaleEnabled = options.tailscaleEnabled === true;
    this.allowTestAddresses = options.allowTestAddresses === true;
    this.tailscaleAddress = this.tailscaleEnabled ? validateTailscaleAddress(options.tailscaleAddress, this.allowTestAddresses) : null;

    const allowlist = options.sourceAllowlist ?? [];
    if (!Array.isArray(allowlist)) throw new TypeError('sourceAllowlist must be an array of IP address strings');
    const normalized = new Set<string>();
    for (const entry of allowlist) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new TypeError('sourceAllowlist entries must be non-empty IP address strings');
      }
      normalized.add(normalizeIp(entry));
    }
    this.sourceAllowlist = normalized;

    const origins = options.allowedOrigins ?? [];
    if (!Array.isArray(origins)) throw new TypeError('allowedOrigins must be an array of origin strings');
    const normalizedOrigins = new Set<string>();
    for (const entry of origins) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new TypeError('allowedOrigins entries must be non-empty origin strings');
      }
      normalizedOrigins.add(entry.trim().toLowerCase());
    }
    this.allowedOrigins = normalizedOrigins;

    this.audioBackpressureBytes = numberOption(
      options.audioBackpressureBytes, GATEWAY_DEFAULTS.audioBackpressureBytes, 'audioBackpressureBytes', 0, 1024 * 1024 * 1024,
    );
    this.maxQueuedAudioChunks = numberOption(options.maxQueuedAudioChunks, GATEWAY_DEFAULTS.maxQueuedAudioChunks, 'maxQueuedAudioChunks', 1, 100_000);
    this.maxQueuedAudioEndFrames = numberOption(
      options.maxQueuedAudioEndFrames, GATEWAY_DEFAULTS.maxQueuedAudioEndFrames, 'maxQueuedAudioEndFrames', 1, 100_000,
    );
    this.maxQueuedAudioBytes = numberOption(
      options.maxQueuedAudioBytes, GATEWAY_DEFAULTS.maxQueuedAudioBytes, 'maxQueuedAudioBytes', 1024, 1024 * 1024 * 1024,
    );
    this.controlBackpressureBytes = numberOption(
      options.controlBackpressureBytes, GATEWAY_DEFAULTS.controlBackpressureBytes, 'controlBackpressureBytes', 0, 1024 * 1024 * 1024,
    );
    this.maxOutboundBytesPerConnection = numberOption(
      options.maxOutboundBytesPerConnection, GATEWAY_DEFAULTS.maxOutboundBytesPerConnection, 'maxOutboundBytesPerConnection', 1, 1024 * 1024 * 1024,
    );
    this.tokenVerifyCacheMs = numberOption(options.tokenVerifyCacheMs, GATEWAY_DEFAULTS.tokenVerifyCacheMs, 'tokenVerifyCacheMs', 0, 3_600_000);
    this.authFailureLimit = numberOption(options.authFailureLimit, GATEWAY_DEFAULTS.authFailureLimit, 'authFailureLimit', 1, 1_000_000);
    this.authFailureWindowMs = numberOption(options.authFailureWindowMs, GATEWAY_DEFAULTS.authFailureWindowMs, 'authFailureWindowMs', 1, 3_600_000);
    this.authFailureCooldownMs = numberOption(options.authFailureCooldownMs, GATEWAY_DEFAULTS.authFailureCooldownMs, 'authFailureCooldownMs', 1, 3_600_000);
    this.tokenRecheckIntervalMs = numberOption(options.tokenRecheckIntervalMs, GATEWAY_DEFAULTS.tokenRecheckIntervalMs, 'tokenRecheckIntervalMs', 1, 3_600_000);
    this.tokenIdleTimeoutMs = numberOption(options.tokenIdleTimeoutMs, GATEWAY_DEFAULTS.tokenIdleTimeoutMs, 'tokenIdleTimeoutMs', 0, 86_400_000);
    this.tokenLivenessSweepMs = numberOption(options.tokenLivenessSweepMs, GATEWAY_DEFAULTS.tokenLivenessSweepMs, 'tokenLivenessSweepMs', 0, 3_600_000);
    this.tokenSupersedeIdleMs = numberOption(options.tokenSupersedeIdleMs, GATEWAY_DEFAULTS.tokenSupersedeIdleMs, 'tokenSupersedeIdleMs', 0, 3_600_000);
    this.tokenLivenessProbeTimeoutMs = numberOption(
      options.tokenLivenessProbeTimeoutMs, GATEWAY_DEFAULTS.tokenLivenessProbeTimeoutMs, 'tokenLivenessProbeTimeoutMs', 0, 60_000,
    );
    this.inboundTokenCheckIntervalMs = numberOption(
      options.inboundTokenCheckIntervalMs, GATEWAY_DEFAULTS.inboundTokenCheckIntervalMs, 'inboundTokenCheckIntervalMs', 0, 3_600_000,
    );
    this.maxWsPayloadBytes = numberOption(options.maxWsPayloadBytes, GATEWAY_DEFAULTS.maxWsPayloadBytes, 'maxWsPayloadBytes', 1024, 64 * 1024 * 1024);
    this.disposeGraceMs = numberOption(options.disposeGraceMs, GATEWAY_DEFAULTS.disposeGraceMs, 'disposeGraceMs', 0, 60_000);
    this.voiceEvents = new GatewayVoiceEventStreams({
      heartbeatMs: numberOption(options.voiceEventsHeartbeatMs, VOICE_EVENTS_HEARTBEAT_MS, 'voiceEventsHeartbeatMs', 1, 3_600_000),
      maxQueue: numberOption(options.voiceEventsMaxQueue, VOICE_EVENTS_MAX_QUEUE, 'voiceEventsMaxQueue', 1, 100_000),
    });
  }

  // -------------------------------------------------------------------------
  // Public lifecycle / introspection
  // -------------------------------------------------------------------------

  /** Actual bound loopback port once started (or the configured port before start). */
  get port(): number {
    return this.boundPort ?? this.configuredPort;
  }

  /** Bound listeners: always loopback, plus the explicit Tailscale address when enabled. */
  get addresses(): GatewayAddress[] {
    return this.listeners.map((listener) => ({
      address: listener.address,
      port: listener.port,
      family: net.isIP(listener.address) === 6 ? 'IPv6' : 'IPv4',
    }));
  }

  get listening(): boolean {
    return this.listeners.length > 0;
  }

  /**
   * True only while the optional second (Tailscale) listener is actually
   * bound. A failed Tailscale bind degrades to loopback-only and reports
   * false here (and `tailscaleEnabled: false` in the runtime snapshot).
   */
  get tailscaleActive(): boolean {
    return this.tailscaleActiveFlag && this.listeners.length > 1;
  }

  /** Non-secret counters for diagnostics / tests. */
  getStats(): GatewayStats {
    let ticketConnections = 0;
    for (const conn of this.conns) {
      if (conn.authKind === 'ticket') ticketConnections++;
    }
    return {
      connections: this.conns.size,
      tokenConnections: this.conns.size - ticketConnections,
      ticketConnections,
      droppedAudioChunks: this.droppedAudioChunks,
      sentAudioChunks: this.sentAudioChunks,
      droppedAudioEndFrames: this.droppedAudioEndFrames,
      droppedControlFrames: this.droppedControlFrames,
      closedSlowConsumers: this.closedSlowConsumers,
      listeners: this.listeners.length,
      uplink: this.getUplinkDiagnostics(),
    };
  }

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
  getUplinkDiagnostics(): GatewayUplinkDiagnostics {
    const connections: GatewayUplinkConnectionDiagnostics[] = [];
    for (const conn of this.conns) connections.push(this.uplinkConnectionSnapshot(conn, true));
    for (const closed of this.closedUplinks) connections.push(closed);
    const selection = this.currentUplinkSelection();
    const unmutedConnections = this.countOpenUnmutedConnections();
    return {
      updatedAt: Date.now(),
      ...cloneUplinkCounters(this.uplinkTotals),
      globalMuted: this.globalMuted,
      mutedConnections: this.mutedConnectionsSnapshot(),
      connections,
      arbitration: {
        switchCount: this.arbitrationSwitchCount,
        lastSwitchAt: this.arbitrationLastSwitchAt,
        selectedConnectionId: selection.selectedConnectionId,
        mode: selection.mode,
        unmutedConnections,
        globalMuted: this.globalMuted,
      },
      arbitrationEvents: this.arbitrationEvents.map((event) => ({ ...event })),
    };
  }

  /**
   * D: the connection currently reported as the uplink source. A steady-held
   * filler is forwarding-selected internally (so its real frames keep flowing
   * and it can still hand over on a confirmed challenger) but is not the
   * source shown to clients or diagnostics.
   */
  private effectiveSelectedConnection(): ClientConnection | null {
    const selected = this.selectedConn;
    if (selected === null) return null;
    if (!this.conns.has(selected) || selected.closed) return null;
    if (selected === this.steadyHeldConn && this.countOpenUnmutedConnections() >= 2) return null;
    return selected;
  }

  /**
   * Client-safe uplink source summary (`selectedConnectionId` + `mode` only).
   * Shared by diagnostics and tailored `state` frames so both surfaces agree.
   */
  private currentUplinkSelection(): GatewayUplinkSelection {
    const selected = this.effectiveSelectedConnection();
    const unmutedConnections = this.countOpenUnmutedConnections();
    return {
      selectedConnectionId: selected !== null ? selected.connId : null,
      mode: unmutedConnections === 0 ? 'none' : unmutedConnections === 1 ? 'single' : 'arbitrated',
    };
  }

  /** Numeric/timestamp only opening voice summary for diagnostics. */
  private voiceSummarySnapshot(conn: ClientConnection): GatewayVoiceSummaryDiagnostics {
    const summary = conn.voiceSummary ?? emptyVoiceSummary();
    const frames = summary.frames;
    const mean = frames > 0 ? summary.rmsSum / frames : null;
    let cv: number | null = null;
    if (frames > 0 && mean !== null && mean > 0) {
      const variance = Math.max(0, summary.rmsSumSq / frames - mean * mean);
      cv = Math.sqrt(variance) / mean;
    }
    return {
      windowMs: VOICE_SUMMARY_WINDOW_MS,
      frames,
      rmsMin: summary.rmsMin === null ? null : Math.round(summary.rmsMin * 100) / 100,
      rmsMax: summary.rmsMax === null ? null : Math.round(summary.rmsMax * 100) / 100,
      rmsMean: mean === null ? null : Math.round(mean * 100) / 100,
      rmsCv: cv === null ? null : Math.round(cv * 1000) / 1000,
      firstFrameAt: summary.firstFrameAt,
      firstVoiceAt: summary.firstVoiceAt,
      voiceFrames: summary.voiceFrames,
      steadyEverSetAt: summary.steadyEverSetAt,
      steadySetCount: summary.steadySetCount,
      steadyClearCount: summary.steadyClearCount,
      dynamicSpeechEver: conn.dynamicSpeechEver === true,
    };
  }

  private uplinkConnectionSnapshot(conn: ClientConnection, open: boolean, closedAt?: number): GatewayUplinkConnectionDiagnostics {
    // Some tests inject minimal fake connections without the uplink object;
    // treat them as zero counters instead of failing the whole snapshot.
    const counters = conn.uplink ?? emptyUplinkCounters();
    const now = closedAt ?? Date.now();
    const lastVoiceAt = conn.lastVoiceAt ?? null;
    const muted = this.isConnectionEffectivelyMuted(conn);
    // L3: reflect the live confirmation window in diagnostics even when no
    // new voice frame arrived since the oldest evidence aged out.
    if (open) this.pruneVoiceChallenge(conn, now);
    return {
      id: conn.connId,
      remote: conn.remoteAddress,
      auth: conn.authKind,
      open,
      openedAt: conn.openedAt,
      ...(closedAt !== undefined ? { closedAt } : {}),
      lastSeq: conn.lastSeq,
      counters: cloneUplinkCounters(counters),
      muted,
      explicitMuted: conn.muted === true,
      voiceActive: open && !muted && lastVoiceAt !== null && now - lastVoiceAt <= VOICE_HOLD_MS,
      lastVoiceAt,
      voiceOnsetAt: conn.voiceOnsetAt ?? null,
      lastRms: conn.lastRms ?? null,
      noiseFloorRms: Math.round((typeof conn.noiseFloorRms === 'number' ? conn.noiseFloorRms : 0) * 100) / 100,
      speechRms: typeof conn.speechRms === 'number' ? Math.round(conn.speechRms * 100) / 100 : null,
      voiceFrames: conn.voiceFrames ?? 0,
      classifiedAsNoiseFrames: conn.classifiedAsNoiseFrames ?? 0,
      noiseFloorUpdatedAt: conn.noiseFloorUpdatedAt ?? null,
      voiceThresholdRms: typeof conn.voiceThresholdRms === 'number' ? Math.round(conn.voiceThresholdRms * 100) / 100 : null,
      rmsStdDev: Math.round((conn.lastRmsStdDev ?? 0) * 100) / 100,
      rmsCoefficientOfVariation: Math.round((conn.lastRmsCv ?? 0) * 1000) / 1000,
      crestFactor: Math.round((conn.lastCrestFactor ?? 0) * 100) / 100,
      rmsHistoryFrames: Array.isArray(conn.rmsHistory) ? conn.rmsHistory.length : 0,
      lastVoiceClass: conn.lastVoiceClass ?? 'none',
      lastNoiseReason: conn.lastNoiseReason ?? 'none',
      steadySignal: conn.steadySignal === true,
      steadySignalSince: conn.steadySignalSince ?? null,
      dynamicSpeechEver: conn.dynamicSpeechEver === true,
      steadyHeld: open && conn === this.steadyHeldConn && conn === this.selectedConn,
      voiceSummary: this.voiceSummarySnapshot(conn),
      challengeFrames: conn.challenge?.frames ?? 0,
      challengeConfirmed: open && !muted && this.challengeIsConfirmed(conn, now),
      selected: open && conn === this.effectiveSelectedConnection(),
      notSelectedFrames: counters.droppedByArbitration,
      mutedFrames: counters.droppedByMute,
    };
  }

  private resetUplinkDiagnostics(): void {
    this.uplinkTotals = emptyUplinkCounters();
    this.closedUplinks.length = 0;
    this.selectedConn = null;
    this.steadyHeldConn = null;
    this.arbitrationSwitchCount = 0;
    this.arbitrationLastSwitchAt = null;
    this.arbitrationEvents = [];
    for (const conn of this.conns) {
      const fresh = emptyUplinkCounters();
      conn.lastVoiceAt = null;
      conn.voiceOnsetAt = null;
      conn.noiseFloorRms = 0;
      conn.lastRms = null;
      conn.speechRms = null;
      conn.voiceFrames = 0;
      conn.rmsHistory = [];
      conn.rmsHistoryAudioMs = [];
      conn.rmsHistoryAt = [];
      conn.steadySignal = false;
      conn.steadySignalSince = null;
      conn.dynamicSpeechEver = false;
      conn.steadyWarmupOnly = false;
      conn.warmupVoicePending = 0;
      conn.voiceSummary = emptyVoiceSummary();
      conn.classifiedAsNoiseFrames = 0;
      conn.lastRmsStdDev = 0;
      conn.lastRmsCv = 0;
      conn.lastCrestFactor = 0;
      conn.lastVoiceClass = 'none';
      conn.lastNoiseReason = 'none';
      conn.noiseFloorUpdatedAt = null;
      conn.voiceThresholdRms = null;
      conn.challenge = null;
      if (Array.isArray(conn.preroll)) conn.preroll.length = 0;
      else (conn as { preroll: UplinkPrerollFrame[] }).preroll = [];
      if (conn.uplink === undefined) {
        (conn as { uplink: GatewayUplinkCounters }).uplink = fresh;
        continue;
      }
      conn.uplink.received = fresh.received;
      conn.uplink.accepted = fresh.accepted;
      conn.uplink.forwardedToHost = fresh.forwardedToHost;
      conn.uplink.droppedByMute = fresh.droppedByMute;
      conn.uplink.droppedByArbitration = fresh.droppedByArbitration;
      conn.uplink.bytes = fresh.bytes;
      conn.uplink.rejected = fresh.rejected;
      conn.uplink.gaps = fresh.gaps;
      conn.uplink.host = fresh.host;
    }
  }

  /** Report the latest snapshot to the Host port (best-effort; never breaks audio handling). */
  private notifyHostUplinkDiagnostics(): void {
    this.hostUplinkLastNotifyAt = Date.now();
    const hook = this.host.reportGatewayUplinkDiagnostics;
    if (typeof hook !== 'function') return;
    try {
      hook.call(this.host, this.getUplinkDiagnostics());
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: reportGatewayUplinkDiagnostics failed', { error: errorName(error) });
    }
  }

  /**
   * M8: audio-frame hot path. Coalesce host diagnostics reports to at most one
   * per HOST_UPLINK_NOTIFY_INTERVAL_MS (leading + trailing edge): no snapshot
   * clone per 20 ms frame, while the final counters still reach the host.
   * State changes / connection close call notifyHostUplinkDiagnostics directly.
   */
  private scheduleHostUplinkDiagnostics(): void {
    if (this.disposed) return;
    if (typeof this.host.reportGatewayUplinkDiagnostics !== 'function') return;
    const now = Date.now();
    const elapsed = now - this.hostUplinkLastNotifyAt;
    if (elapsed >= HOST_UPLINK_NOTIFY_INTERVAL_MS) {
      if (this.hostUplinkNotifyTimer !== null) {
        clearTimeout(this.hostUplinkNotifyTimer);
        this.hostUplinkNotifyTimer = null;
      }
      this.notifyHostUplinkDiagnostics();
      return;
    }
    if (this.hostUplinkNotifyTimer !== null) return;
    const timer = setTimeout(() => {
      this.hostUplinkNotifyTimer = null;
      if (this.disposed) return;
      this.notifyHostUplinkDiagnostics();
    }, Math.max(20, HOST_UPLINK_NOTIFY_INTERVAL_MS - elapsed));
    timer.unref?.();
    this.hostUplinkNotifyTimer = timer;
  }

  private countUplinkRejected(conn: ClientConnection, category: keyof GatewayUplinkRejected): void {
    if (conn.uplink === undefined) {
      (conn as unknown as { uplink: GatewayUplinkCounters }).uplink = emptyUplinkCounters();
    }
    conn.uplink.rejected[category] += 1;
    this.uplinkTotals.rejected[category] += 1;
  }

  private countHostAudioResult(conn: ClientConnection, result: boolean | AudioUplinkResult | void): void {
    if (conn.uplink === undefined) {
      (conn as unknown as { uplink: GatewayUplinkCounters }).uplink = emptyUplinkCounters();
    }
    let accepted = false;
    let rejected = false;
    let reason = 'returnedFalse';
    if (result === true) accepted = true;
    else if (result === false) rejected = true;
    else if (isRecord(result)) {
      if (result.accepted === true) accepted = true;
      else if (result.accepted === false) rejected = true;
      else rejected = true;
      if (typeof result.reason === 'string' && result.reason.length > 0) reason = result.reason.slice(0, 64);
    }
    if (accepted) {
      conn.uplink.host.accepted += 1;
      this.uplinkTotals.host.accepted += 1;
      return;
    }
    if (rejected) {
      conn.uplink.host.rejected += 1;
      this.uplinkTotals.host.rejected += 1;
      conn.uplink.host.rejectedByReason[reason] = (conn.uplink.host.rejectedByReason[reason] ?? 0) + 1;
      this.uplinkTotals.host.rejectedByReason[reason] = (this.uplinkTotals.host.rejectedByReason[reason] ?? 0) + 1;
      return;
    }
    // Legacy host returned undefined/void: no acceptance evidence; never count as delivered.
    conn.uplink.host.unknown += 1;
    this.uplinkTotals.host.unknown += 1;
  }

  /** H4: effective mute = global mute layer OR this connection's explicit mute. */
  private isConnectionEffectivelyMuted(conn: ClientConnection): boolean {
    return this.globalMuted || conn.muted === true;
  }

  private countOpenUnmutedConnections(): number {
    let count = 0;
    for (const conn of this.conns) {
      if (conn.closed || this.isConnectionEffectivelyMuted(conn)) continue;
      count += 1;
    }
    return count;
  }

  /** Per-connection effective mute map (diagnostics / explicit HTTP state query only). */
  private mutedConnectionsSnapshot(): Record<string, boolean> {
    const map: Record<string, boolean> = {};
    for (const conn of this.conns) {
      if (conn.closed) continue;
      map[String(conn.connId)] = this.isConnectionEffectivelyMuted(conn);
    }
    return map;
  }

  /** Mute summary reported to the Host (RPC state mirrors the same single source). */
  private muteStateSnapshot(): GatewayMuteState {
    const connections: GatewayMuteConnectionState[] = [];
    const mutedConnections: Record<string, boolean> = {};
    for (const conn of this.conns) {
      if (conn.closed) continue;
      const muted = this.isConnectionEffectivelyMuted(conn);
      connections.push({ id: conn.connId, muted, explicitMuted: conn.muted === true });
      mutedConnections[String(conn.connId)] = muted;
    }
    return { globalMuted: this.globalMuted, mutedConnections, connections };
  }

  private reportMuteState(): void {
    const hook = this.host.reportGatewayMuteState;
    if (typeof hook !== 'function') return;
    try {
      hook.call(this.host, this.muteStateSnapshot());
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: reportGatewayMuteState failed', { error: errorName(error) });
    }
  }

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
  private analyzeVoiceFrame(conn: ClientConnection, pcm: Buffer, now: number): { rms: number; hasVoice: boolean } {
    const rms = pcm16Rms(pcm);
    const peak = pcm16Peak(pcm);
    if (!Array.isArray(conn.rmsHistory)) conn.rmsHistory = [];
    if (!Array.isArray(conn.rmsHistoryAudioMs)) conn.rmsHistoryAudioMs = [];
    if (!Array.isArray(conn.rmsHistoryAt)) conn.rmsHistoryAt = [];
    if (conn.voiceSummary === undefined) conn.voiceSummary = emptyVoiceSummary();
    const durationMs = (pcm.length / 2 / 16_000) * 1000;
    conn.rmsHistory.push(rms);
    conn.rmsHistoryAudioMs.push(durationMs);
    conn.rmsHistoryAt.push(now);
    // Defensive: keep the parallel duration array aligned if a partially
    // initialized/legacy connection invokes the detector.
    while (conn.rmsHistoryAudioMs.length < conn.rmsHistory.length) conn.rmsHistoryAudioMs.unshift(durationMs);
    if (conn.rmsHistoryAudioMs.length > conn.rmsHistory.length) {
      conn.rmsHistoryAudioMs.splice(0, conn.rmsHistoryAudioMs.length - conn.rmsHistory.length);
    }
    while (conn.rmsHistoryAt.length < conn.rmsHistory.length) conn.rmsHistoryAt.unshift(now);
    if (conn.rmsHistoryAt.length > conn.rmsHistory.length) {
      conn.rmsHistoryAt.splice(0, conn.rmsHistoryAt.length - conn.rmsHistory.length);
    }
    let historyAudioMs = 0;
    for (const value of conn.rmsHistoryAudioMs) historyAudioMs += value;
    // L-b: bound the window by REAL AUDIO DURATION, not wall-clock arrival.
    // Keep at least 52 frames, and keep extending the window for <20 ms frames
    // until it holds at least VOICE_STEADY_MIN_SPAN_MS of audio (hard-capped).
    while (
      conn.rmsHistory.length > VOICE_RMS_HISTORY_FRAMES
      && (historyAudioMs - (conn.rmsHistoryAudioMs[0] ?? 0) >= VOICE_STEADY_MIN_SPAN_MS
        || conn.rmsHistory.length > VOICE_RMS_HISTORY_MAX_FRAMES)
    ) {
      conn.rmsHistory.shift();
      historyAudioMs -= conn.rmsHistoryAudioMs.shift() ?? 0;
      conn.rmsHistoryAt.shift();
    }
    const history = conn.rmsHistory;
    let mean = 0;
    for (const value of history) mean += value;
    mean /= history.length;
    let variance = 0;
    for (const value of history) variance += (value - mean) * (value - mean);
    variance /= history.length;
    const stdDev = Math.sqrt(variance);
    const cv = mean > 0 ? stdDev / mean : 0;
    const crestFactor = rms > 0 ? peak / rms : 0;

    // Regression (warm-up residue steals the uplink): short-window stationary
    // suppression. A DENSE constant-envelope stream below high-confidence
    // loudness is noise even before the >=1 s steadySignal window fills. Sparse
    // (slow) voice is exempt because its inter-frame gaps exceed
    // VOICE_STATIONARY_DENSE_MAX_GAP_MS; dynamic quiet speech is exempt via CV /
    // swing. This is NOT an earlier steadySignal: the flag keeps its 1 s window.
    const shortLen = Math.min(history.length, VOICE_STATIONARY_WINDOW_FRAMES);
    let shortMean = 0;
    for (let i = history.length - shortLen; i < history.length; i += 1) shortMean += history[i]!;
    shortMean /= Math.max(1, shortLen);
    let shortVariance = 0;
    let shortMin = Number.POSITIVE_INFINITY;
    let shortMax = Number.NEGATIVE_INFINITY;
    for (let i = history.length - shortLen; i < history.length; i += 1) {
      const value = history[i]!;
      shortVariance += (value - shortMean) * (value - shortMean);
      if (value < shortMin) shortMin = value;
      if (value > shortMax) shortMax = value;
    }
    shortVariance /= Math.max(1, shortLen);
    const shortStdDev = Math.sqrt(shortVariance);
    const shortCv = shortMean > 0 ? shortStdDev / shortMean : 0;
    const shortSwing = shortMean > 0 ? (shortMax - shortMin) / shortMean : 0;
    let dense = true;
    for (let i = history.length - shortLen + 1; i < history.length; i += 1) {
      if (conn.rmsHistoryAt[i]! - conn.rmsHistoryAt[i - 1]! > VOICE_STATIONARY_DENSE_MAX_GAP_MS) {
        dense = false;
        break;
      }
    }
    const tightLen = Math.min(history.length, VOICE_STATIONARY_TIGHT_FRAMES);
    let tightMean = 0;
    let tightMin = Number.POSITIVE_INFINITY;
    let tightMax = Number.NEGATIVE_INFINITY;
    for (let i = history.length - tightLen; i < history.length; i += 1) {
      const value = history[i]!;
      tightMean += value;
      if (value < tightMin) tightMin = value;
      if (value > tightMax) tightMax = value;
    }
    tightMean /= Math.max(1, tightLen);
    let tightVariance = 0;
    for (let i = history.length - tightLen; i < history.length; i += 1) {
      tightVariance += (history[i]! - tightMean) * (history[i]! - tightMean);
    }
    tightVariance /= Math.max(1, tightLen);
    const tightCv = tightMean > 0 ? Math.sqrt(tightVariance) / tightMean : 0;
    const tightSwing = tightMean > 0 ? (tightMax - tightMin) / tightMean : 0;
    let tightDense = true;
    for (let i = history.length - tightLen + 1; i < history.length; i += 1) {
      if (conn.rmsHistoryAt[i]! - conn.rmsHistoryAt[i - 1]! > VOICE_STATIONARY_DENSE_MAX_GAP_MS) {
        tightDense = false;
        break;
      }
    }

    // Review High-1/Medium-1: recoverable steady-signal flag with hysteresis.
    // Review L-b: the >=1 s requirement is the sum of the window's frame audio
    // durations (historyAudioMs above), never the wall-clock span.
    let steadySignal = conn.steadySignal === true;
    let clearedSteady = false;
    if (steadySignal) {
      if (cv >= VOICE_STEADY_CLEAR_CV || mean >= VOICE_STEADY_MAX_RMS) {
        steadySignal = false;
        conn.steadySignalSince = null;
        clearedSteady = true;
        conn.voiceSummary.steadyClearCount += 1;
      }
    } else if (
      history.length > 1
      && historyAudioMs >= VOICE_STEADY_MIN_SPAN_MS
      && cv < VOICE_STEADY_SET_CV
      && mean >= VOICE_STEADY_MIN_RMS
      && mean < VOICE_STEADY_MAX_RMS
    ) {
      steadySignal = true;
      conn.steadySignalSince = now;
      if (conn.voiceSummary.steadyEverSetAt === null) conn.voiceSummary.steadyEverSetAt = now;
      conn.voiceSummary.steadySetCount += 1;
      if (conn.dynamicSpeechEver !== true) conn.steadyWarmupOnly = true;
      // A steady stream must not ride on voice evidence gathered while it was
      // still warming up. Its real pre-roll is kept; a new challenge can only
      // start after the flag clears and real dynamics return.
      conn.challenge = null;
    }
    conn.steadySignal = steadySignal;
    const stationaryWarmup = history.length >= VOICE_STATIONARY_MIN_FRAMES
      && !clearedSteady
      && (
        (dense
          && shortLen >= VOICE_STATIONARY_WINDOW_FRAMES
          && shortMean >= VOICE_STEADY_MIN_RMS
          && shortMean < VOICE_STEADY_MAX_RMS
          && shortCv < VOICE_DYNAMIC_MIN_CV
          && shortSwing < VOICE_DYNAMIC_MIN_SWING)
        || (tightDense
          && tightLen >= VOICE_STATIONARY_TIGHT_FRAMES
          && tightMean >= VOICE_STEADY_MIN_RMS
          && tightMean < VOICE_STEADY_MAX_RMS
          && tightCv < VOICE_STATIONARY_TIGHT_MAX_CV
          && tightSwing < VOICE_STATIONARY_TIGHT_MAX_SWING)
      );

    const floor = typeof conn.noiseFloorRms === 'number' ? conn.noiseFloorRms : 0;
    conn.noiseFloorRms = floor;
    const relativeThreshold = floor * VOICE_NOISE_FLOOR_FACTOR;
    let hasVoice = false;
    let noiseReason: ClientConnection['lastNoiseReason'] = 'none';
    if (rms < VOICE_MIN_RMS) {
      noiseReason = 'belowAbsolute';
    } else if (rms < relativeThreshold) {
      noiseReason = 'belowFloor';
    } else if (steadySignal) {
      // Stationary signal/noise at ANY level below the high-confidence ceiling.
      noiseReason = 'steadySignal';
    } else if (stationaryWarmup) {
      // Dense stationary signal below high-confidence loudness: noise, even
      // before the >=1 s steadySignal window is full (and in the 0.06-0.10 CV
      // gray zone where steadySignal never sets).
      noiseReason = 'stationary';
    } else {
      hasVoice = true;
    }
    // Conservative floor adaptation: only clearly non-voice frames feed the
    // EMA, and the estimate is hard-capped at 0.5 x VOICE_MIN_RMS.
    if (noiseReason === 'belowAbsolute' || noiseReason === 'steadySignal' || noiseReason === 'stationary') {
      const target = Math.min(rms, VOICE_NOISE_FLOOR_MAX_RMS);
      conn.noiseFloorRms = Math.min(
        VOICE_NOISE_FLOOR_MAX_RMS,
        floor + (target - floor) * VOICE_NOISE_FLOOR_EMA,
      );
      conn.noiseFloorUpdatedAt = now;
    }
    if (!hasVoice) {
      conn.classifiedAsNoiseFrames = (typeof conn.classifiedAsNoiseFrames === 'number' ? conn.classifiedAsNoiseFrames : 0) + 1;
    } else if (conn.noiseFloorRms > 0) {
      conn.noiseFloorRms *= 0.999;
    }
    if (typeof conn.warmupVoicePending !== 'number') conn.warmupVoicePending = 0;
    if (hasVoice && conn.dynamicSpeechEver !== true && history.length < VOICE_STATIONARY_MIN_FRAMES) {
      // The first two frames of a connection cannot show dynamics yet; hold
      // them as provisional voice instead of committing steady residue.
      conn.warmupVoicePending += 1;
    } else if (hasVoice) {
      // Real voice evidence (dynamic, sparse or high-confidence loud) makes
      // any provisional leading frames legitimate after all.
      conn.warmupVoicePending = 0;
    } else if (noiseReason === 'stationary' && conn.warmupVoicePending > 0) {
      // The dense stationary window proves the provisional leading frames were
      // warm-up residue, not speech: roll them back out of every voice counter
      // / challenge so neither voiceFrames nor lastVoiceAt nor a challenge can
      // be built from a steady warm-up.
      const pending = conn.warmupVoicePending;
      conn.warmupVoicePending = 0;
      conn.voiceFrames = Math.max(0, conn.voiceFrames - pending);
      conn.classifiedAsNoiseFrames += pending;
      conn.lastVoiceAt = null;
      conn.voiceOnsetAt = null;
      conn.speechRms = null;
      conn.challenge = null;
      const pendingSummary = conn.voiceSummary;
      if (pendingSummary !== undefined) {
        pendingSummary.voiceFrames = Math.max(0, pendingSummary.voiceFrames - pending);
        if (pendingSummary.voiceFrames === 0) pendingSummary.firstVoiceAt = null;
      }
    }
    conn.lastRms = rms;
    conn.lastRmsStdDev = stdDev;
    conn.lastRmsCv = cv;
    conn.lastCrestFactor = crestFactor;
    conn.lastVoiceClass = hasVoice ? 'voice' : 'noise';
    conn.lastNoiseReason = noiseReason;
    // Opening <=2 s / <=60 frame numeric summary (no audio content).
    const summary = conn.voiceSummary;
    if (summary.firstFrameAt === null) summary.firstFrameAt = now;
    if (summary.frames < VOICE_SUMMARY_MAX_FRAMES
      && now - summary.firstFrameAt <= VOICE_SUMMARY_WINDOW_MS) {
      summary.frames += 1;
      summary.rmsSum += rms;
      summary.rmsSumSq += rms * rms;
      if (summary.rmsMin === null || rms < summary.rmsMin) summary.rmsMin = rms;
      if (summary.rmsMax === null || rms > summary.rmsMax) summary.rmsMax = rms;
      if (hasVoice) summary.voiceFrames += 1;
    }
    if (hasVoice) {
      if (summary.firstVoiceAt === null) summary.firstVoiceAt = now;
      // Real voice evidence: not a dense stationary warm-up frame. Sparse
      // constant-envelope challengers and high-confidence loud frames qualify;
      // the first two ambiguous frames (history < 3) do not.
      if (history.length >= VOICE_STATIONARY_MIN_FRAMES) conn.dynamicSpeechEver = true;
      if (conn.dynamicSpeechEver === true) conn.steadyWarmupOnly = false;
    }
    // L3: report the threshold consistent with the floor exposed in the same
    // snapshot (i.e. after this frame's floor update). With the capped floor
    // this is always VOICE_MIN_RMS, but keep the formula explicit.
    conn.voiceThresholdRms = Math.max(VOICE_MIN_RMS, conn.noiseFloorRms * VOICE_NOISE_FLOOR_FACTOR);
    return { rms, hasVoice };
  }

  /** B: build a fresh one-frame challenge from this voice frame. */
  private createVoiceChallenge(sample: VoiceChallengeFrame): VoiceChallenge {
    return {
      startAt: sample.at,
      lastAt: sample.at,
      frames: 1,
      audioMs: sample.audioMs,
      rmsSum: sample.rms,
      evidence: [sample],
      prerollOverlapTrimmed: false,
    };
  }

  /**
   * B/L-a: derive the summary counters from the retained sliding-window
   * evidence. Only the segment after the MOST RECENT >120 ms gap counts:
   * `bufferUplinkPreroll` discards everything before that gap, so counting the
   * carried-over older segment would confirm (and select) with only a post-gap
   * tail's worth of real audio (e.g. 80 ms) while reporting >=120 ms.
   */
  private recomputeVoiceChallenge(challenge: VoiceChallenge): void {
    const evidence = challenge.evidence;
    let segmentStart = 0;
    for (let i = 1; i < evidence.length; i += 1) {
      if (evidence[i]!.at - evidence[i - 1]!.at > VOICE_CONFIRM_MAX_GAP_MS) segmentStart = i;
    }
    let audioMs = 0;
    let rmsSum = 0;
    let frames = 0;
    for (let i = segmentStart; i < evidence.length; i += 1) {
      const frame = evidence[i]!;
      audioMs += frame.audioMs;
      rmsSum += frame.rms;
      frames += 1;
    }
    challenge.frames = frames;
    challenge.audioMs = audioMs;
    challenge.rmsSum = rmsSum;
    const newest = evidence[evidence.length - 1];
    if (newest !== undefined) challenge.lastAt = newest.at;
  }

  /**
   * L3: drop evidence that aged out of the confirmation window even when no
   * new voice frame arrives, so diagnostics (`challengeFrames`) and
   * confirmation never report a stale challenge. Never advances startAt (L1).
   */
  private pruneVoiceChallenge(conn: ClientConnection, now: number): void {
    const challenge = conn.challenge;
    if (challenge === null || challenge === undefined) return;
    const evidence = Array.isArray(challenge.evidence) ? challenge.evidence : [];
    challenge.evidence = evidence;
    const cutoff = now - VOICE_CONFIRM_WINDOW_MS;
    let drop = 0;
    while (drop < evidence.length && evidence[drop]!.at < cutoff) drop += 1;
    if (drop > 0) evidence.splice(0, drop);
    if (evidence.length === 0) {
      conn.challenge = null;
      return;
    }
    if (drop > 0) this.recomputeVoiceChallenge(challenge);
  }

  /**
   * Record one accepted, non-muted frame. `voiceOnsetAt` / `lastVoiceAt` keep
   * the 1.2 s speech-burst activity used for diagnostics and incumbent hold.
   * H2 confirmation evidence is accumulated only while this connection is NOT
   * the selected source; a single-frame spike can never complete it.
   */
  private noteUplinkVoiceActivity(conn: ClientConnection, hasVoice: boolean, rms: number, durationMs: number, now: number): void {
    if (conn.steadySignal === true) {
      // A steady-noise connection never starts or extends a challenge: its
      // frames are not voice evidence, and any warm-up evidence is stale.
      conn.challenge = null;
      return;
    }
    if (!hasVoice) return;
    conn.voiceFrames = (typeof conn.voiceFrames === 'number' ? conn.voiceFrames : 0) + 1;
    conn.speechRms = typeof conn.speechRms === 'number' ? conn.speechRms * 0.7 + rms * 0.3 : rms;
    const wasActive = conn.lastVoiceAt !== null && now - conn.lastVoiceAt <= VOICE_HOLD_MS;
    if (!wasActive) conn.voiceOnsetAt = now;
    conn.lastVoiceAt = now;
    if (conn === this.selectedConn) return;
    const sample: VoiceChallengeFrame = { at: now, audioMs: durationMs, rms };
    if (conn.challenge !== null && conn.challenge !== undefined) this.pruneVoiceChallenge(conn, now);
    const challenge = conn.challenge;
    if (challenge === null || challenge === undefined) {
      conn.challenge = this.createVoiceChallenge(sample);
      return;
    }
    // B: a real speech micro-pause (>120 ms) no longer wipes accumulated
    // evidence. Only a LONE older spike is discarded, so a single loud click
    // followed by silence still cannot be carried into the next phrase.
    if (now - challenge.lastAt > VOICE_CONFIRM_MAX_GAP_MS
      && challenge.frames < VOICE_CONFIRM_RETAIN_MIN_FRAMES) {
      conn.challenge = this.createVoiceChallenge(sample);
      return;
    }
    const evidence = Array.isArray(challenge.evidence) ? challenge.evidence : [];
    challenge.evidence = evidence;
    evidence.push(sample);
    const cutoff = now - VOICE_CONFIRM_WINDOW_MS;
    let drop = 0;
    while (drop < evidence.length && evidence[drop]!.at < cutoff) drop += 1;
    if (drop > 0) evidence.splice(0, drop);
    // Medium-2: at most one >120 ms gap may remain in the evidence. A second
    // long gap means the earlier isolated clicks are a different phrase:
    // collapse the evidence to the segment after the newest long gap.
    const longGapIndexes: number[] = [];
    for (let i = 1; i < evidence.length; i += 1) {
      if (evidence[i]!.at - evidence[i - 1]!.at > VOICE_CONFIRM_MAX_GAP_MS) longGapIndexes.push(i);
    }
    if (longGapIndexes.length > VOICE_CONFIRM_MAX_LONG_GAPS) {
      const newestLongGap = longGapIndexes[longGapIndexes.length - 1]!;
      evidence.splice(0, newestLongGap);
      // The older segment belongs to a different phrase: reset the onset to
      // the surviving segment so its pre-roll does not replay stale clicks.
      // (Forward only; the sliding window itself never moves startAt.)
      const survivingOnset = evidence[0];
      if (survivingOnset !== undefined && survivingOnset.at > challenge.startAt) challenge.startAt = survivingOnset.at;
    }
    this.recomputeVoiceChallenge(challenge);
    // L1: startAt is the phrase onset and never advances with the sliding
    // evidence window (nor backwards). Only the explicit M1 overlap trim may
    // move it forward, so real audio from the first voice frame is kept.
  }

  /**
   * H2: sustained voice confirmation — frames AND real audio duration, a
   * recent frame, at most one >120 ms inter-frame gap in the evidence, and a
   * tail that ends with at least two <=120 ms gaps (Medium-2). Evidence is
   * pruned by wall clock here so stale frames can never confirm (L3).
   */
  private challengeIsConfirmed(conn: ClientConnection, now: number): boolean {
    if (conn.challenge === null || conn.challenge === undefined) return false;
    this.pruneVoiceChallenge(conn, now);
    const challenge = conn.challenge;
    if (challenge === null || challenge === undefined) return false;
    if (challenge.frames < VOICE_CONFIRM_MIN_FRAMES) return false;
    if (challenge.audioMs < VOICE_CONFIRM_MS) return false;
    if (now - challenge.lastAt > VOICE_CONFIRM_MAX_GAP_MS) return false;
    const evidence = challenge.evidence;
    if (evidence.length < 2) return false;
    let longGaps = 0;
    for (let i = 1; i < evidence.length; i += 1) {
      if (evidence[i]!.at - evidence[i - 1]!.at > VOICE_CONFIRM_MAX_GAP_MS) longGaps += 1;
    }
    if (longGaps > VOICE_CONFIRM_MAX_LONG_GAPS) return false;
    const tailGaps = Math.min(VOICE_CONFIRM_TAIL_SHORT_GAPS, evidence.length - 1);
    for (let i = 0; i < tailGaps; i += 1) {
      const index = evidence.length - 1 - i;
      if (evidence[index]!.at - evidence[index - 1]!.at > VOICE_CONFIRM_MAX_GAP_MS) return false;
    }
    return true;
  }

  private challengeMeanRms(conn: ClientConnection): number {
    const challenge = conn.challenge;
    if (challenge === null || challenge.frames <= 0) return 0;
    return challenge.rmsSum / challenge.frames;
  }

  private isVoiceActive(conn: ClientConnection, now: number): boolean {
    return !this.isConnectionEffectivelyMuted(conn)
      && conn.lastVoiceAt !== null
      && now - conn.lastVoiceAt <= VOICE_HOLD_MS;
  }

  /**
   * N1: does any other unmuted connection currently present live voice
   * evidence (a challenge whose last voice frame is within the confirmation
   * gap)? Used to withhold a NON-steady incumbent's non-voice frames during a
   * pending handover so MOSS does not first hear a stale silence run from the
   * previous speaker. The caller exempts a steadySignal incumbent: its frames
   * are noise and withholding them across a sparse challenger's whole
   * confirmation window only creates a Host frame hole (see handleAudioFrame).
   */
  private hasActiveVoiceChallenger(incumbent: ClientConnection, now: number): boolean {
    for (const conn of this.conns) {
      if (conn === incumbent || conn.closed || this.isConnectionEffectivelyMuted(conn)) continue;
      const challenge = conn.challenge;
      if (challenge !== null && challenge !== undefined
        && now - challenge.lastAt <= VOICE_CONFIRM_MAX_GAP_MS) return true;
    }
    return false;
  }

  /**
   * Keep one real (never synthesized) frame in the bounded pre-roll FIFO.
   *
   * N3: the FIFO always starts at the current challenge's first voice frame
   * (challenge.startAt), preceded by at most VOICE_PREROLL_PRE_ONSET_MS of
   * real lead-in. A slow challenger (e.g. 20 ms frames delivered every 65 ms)
   * therefore keeps its very first frame through confirmation; the old
   * 300 ms wall trim dropped it right before it could be handed over.
   */
  private bufferUplinkPreroll(conn: ClientConnection, pcm: Buffer, now: number, voice: boolean): void {
    if (!Array.isArray(conn.preroll)) (conn as { preroll: UplinkPrerollFrame[] }).preroll = [];
    const durationMs = (pcm.length / 2 / 16_000) * 1000;
    // A long delivery gap is an audio discontinuity: never splice stale frames
    // from an earlier burst into the new challenge's pre-roll.
    const previous = conn.preroll[conn.preroll.length - 1];
    if (previous !== undefined && now - previous.at > VOICE_CONFIRM_MAX_GAP_MS) conn.preroll.length = 0;
    conn.preroll.push({ pcm, at: now, durationMs, voice });

    // Align the FIFO start with the current challenge burst. Earlier frames
    // (an old burst's voice or long silence/noise) are discarded; only at most
    // VOICE_PREROLL_PRE_ONSET_MS of real frames immediately before the burst
    // is kept as weak-syllable lead-in.
    const challenge = conn.challenge;
    if (challenge !== null && challenge !== undefined) {
      let firstOfChallenge = conn.preroll.findIndex((frame) => frame.at >= challenge.startAt);
      if (firstOfChallenge < 0) firstOfChallenge = conn.preroll.length - 1;
      let keepFrom = firstOfChallenge;
      let leadInMs = 0;
      for (let i = firstOfChallenge - 1; i >= 0; i -= 1) {
        leadInMs += conn.preroll[i]!.durationMs;
        if (leadInMs > VOICE_PREROLL_PRE_ONSET_MS) break;
        keepFrom = i;
      }
      if (keepFrom > 0) conn.preroll.splice(0, keepFrom);
    }

    // Hard memory bounds over the retained real audio (never a time-based trim
    // shorter than the arbitration window). L1: evict the oldest NON-voice
    // frames first so a sparse challenge never loses its first voice frames.
    this.trimUplinkPreroll(conn, VOICE_PREROLL_MAX_AUDIO_MS, VOICE_PREROLL_MAX_FRAMES, true);
  }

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
  private trimUplinkPreroll(conn: ClientConnection, maxAudioMs: number, maxFrames: number, evictNonVoiceFirst: boolean): void {
    if (!Array.isArray(conn.preroll)) return;
    let totalMs = 0;
    for (const frame of conn.preroll) totalMs += frame.durationMs;
    while (conn.preroll.length > 1 && (totalMs > maxAudioMs || conn.preroll.length > maxFrames)) {
      let removeAt = 0;
      if (evictNonVoiceFirst) {
        const nonVoice = conn.preroll.findIndex((frame) => !frame.voice);
        if (nonVoice >= 0) removeAt = nonVoice;
      }
      const removed = conn.preroll.splice(removeAt, 1)[0];
      if (removed !== undefined) totalMs -= removed.durationMs;
    }
  }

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
  private tightenGateBlockedChallengerPreroll(conn: ClientConnection, incumbent: ClientConnection): void {
    const challenge = conn.challenge;
    const incumbentLastVoiceAt = incumbent.lastVoiceAt;
    if (challenge === null || challenge === undefined || incumbentLastVoiceAt === null) return;
    if (!challenge.prerollOverlapTrimmed) {
      let overlaps = false;
      for (const frame of conn.preroll) {
        if (frame.at <= incumbentLastVoiceAt) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) return;
      challenge.prerollOverlapTrimmed = true;
    }
    this.trimUplinkPreroll(conn, VOICE_ENERGY_GATE_MS, VOICE_PREROLL_MAX_FRAMES, false);
    const oldest = conn.preroll[0];
    if (oldest !== undefined && challenge.startAt < oldest.at) challenge.startAt = oldest.at;
  }

  /** Forward one frame to the Host and account for the call attempt. */
  private forwardUplinkFrame(conn: ClientConnection, pcm: Buffer): void {
    conn.uplink.forwardedToHost += 1;
    this.uplinkTotals.forwardedToHost += 1;
    try {
      const result = this.host.sendAudioUp(pcm);
      this.countHostAudioResult(conn, result);
    } catch (error) {
      conn.uplink.host.threw += 1;
      this.uplinkTotals.host.threw += 1;
      this.logError('host.sendAudioUp failed', error);
      this.sendWsError(conn, 'internal', '上行音频转发失败');
    }
  }

  /** H1/H2: hand over the whole real-audio pre-roll once, oldest frame first. */
  private flushConnectionPreroll(conn: ClientConnection): void {
    if (conn.preroll.length === 0) return;
    const frames = conn.preroll.splice(0);
    let startIndex = 0;
    const firstVoiceIndex = frames.findIndex((frame) => frame.voice);
    if (firstVoiceIndex > 0) {
      // Keep at most VOICE_PREROLL_PRE_ONSET_MS of real weak-syllable lead-in
      // before the first detected voice frame; discard older silence/noise.
      let leadInMs = 0;
      for (let i = firstVoiceIndex - 1; i >= 0; i -= 1) {
        leadInMs += frames[i]!.durationMs;
        if (leadInMs > VOICE_PREROLL_PRE_ONSET_MS) {
          startIndex = i + 1;
          break;
        }
      }
    }
    for (let i = startIndex; i < frames.length; i += 1) {
      const frame = frames[i]!;
      if (conn.closed) break;
      // These frames were tentatively counted as arbitration drops while they
      // waited in the pre-roll; moving them to forwarded keeps the invariant
      // accepted = forwardedToHost + droppedByMute + droppedByArbitration.
      if (conn.uplink.droppedByArbitration > 0) conn.uplink.droppedByArbitration -= 1;
      if (this.uplinkTotals.droppedByArbitration > 0) this.uplinkTotals.droppedByArbitration -= 1;
      this.forwardUplinkFrame(conn, frame.pcm);
    }
  }

  /**
   * B: does the candidate's challenge window show real energy dynamics?
   * Computed over ALL analysed RMS frames from challenge.startAt (including
   * low/dip frames the voice-only evidence list drops) or, as a fallback, over
   * the challenge evidence itself. High-confidence loud input (>=1024 RMS) is
   * exempt exactly like steadySignal. A dense stationary RMS>=36 residue has
   * CV ~0 and swing ~0, so it can never win a cold-start initial election.
   */
  private challengeHasEnergyDynamics(conn: ClientConnection): boolean {
    const challenge = conn.challenge;
    if (challenge === null || challenge === undefined) return false;
    const values: number[] = [];
    if (Array.isArray(conn.rmsHistory) && Array.isArray(conn.rmsHistoryAt)) {
      const length = Math.min(conn.rmsHistory.length, conn.rmsHistoryAt.length);
      for (let i = 0; i < length; i += 1) {
        if (conn.rmsHistoryAt[i]! >= challenge.startAt) values.push(conn.rmsHistory[i]!);
      }
    }
    if (values.length < 2) {
      values.length = 0;
      for (const frame of challenge.evidence) values.push(frame.rms);
    }
    if (values.length === 0) return false;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const value of values) {
      sum += value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    const mean = sum / values.length;
    if (mean >= VOICE_STEADY_MAX_RMS) return true;
    if (values.length < 2 || mean <= 0) return false;
    let variance = 0;
    for (const value of values) variance += (value - mean) * (value - mean);
    variance /= values.length;
    const cv = Math.sqrt(variance) / mean;
    const swing = (max - min) / mean;
    return cv >= VOICE_DYNAMIC_MIN_CV || swing >= VOICE_DYNAMIC_MIN_SWING;
  }

  /** Select the strongest confirmed DYNAMIC voice candidate when there is no incumbent. */
  private pickInitialSelection(now: number): ClientConnection | null {
    let best: ClientConnection | null = null;
    let bestRms = 0;
    for (const conn of this.conns) {
      if (conn.closed || this.isConnectionEffectivelyMuted(conn)) continue;
      if (conn.steadySignal === true) continue;
      if (!this.challengeIsConfirmed(conn, now)) continue;
      // B: RMS alone is never enough for a cold-start / re-election. The
      // candidate must have shown real frame-to-frame energy dynamics (or
      // sparse / high-confidence loud voice); stationary RMS>=36 residue is not
      // a new source even before the >=1 s steadySignal window fills.
      if (conn.dynamicSpeechEver !== true) continue;
      if (!this.challengeHasEnergyDynamics(conn)) continue;
      const mean = this.challengeMeanRms(conn);
      if (best === null || mean > bestRms || (mean === bestRms && conn.connId > best.connId)) {
        best = conn;
        bestRms = mean;
      }
    }
    return best;
  }

  /** Append one bounded per-call arbitration event (numeric/enums only). */
  private pushArbitrationEvent(
    reason: GatewayArbitrationEventReason,
    from: number | null,
    to: number | null,
    subject: ClientConnection | null,
    incumbent: ClientConnection | null,
    now: number,
  ): void {
    const challenge = subject?.challenge ?? null;
    const challengeFrames = challenge?.frames ?? 0;
    const challengeAudioMs = Math.round((challenge?.audioMs ?? 0) * 10) / 10;
    let meanRms: number | null = null;
    if (subject !== null) {
      const raw = challenge !== null && challenge.frames > 0
        ? this.challengeMeanRms(subject)
        : subject.speechRms ?? subject.lastRms ?? null;
      if (typeof raw === 'number' && Number.isFinite(raw)) meanRms = Math.round(raw * 100) / 100;
    }
    this.arbitrationEvents.push({
      at: now,
      from,
      to,
      reason,
      challengeFrames,
      challengeAudioMs,
      meanRms,
      incumbentLastVoiceAt: incumbent?.lastVoiceAt ?? null,
      incumbentSteady: incumbent?.steadySignal === true,
    });
    if (this.arbitrationEvents.length > MAX_ARBITRATION_EVENTS) {
      this.arbitrationEvents.splice(0, this.arbitrationEvents.length - MAX_ARBITRATION_EVENTS);
    }
  }

  /**
   * H2/N1: a confirmed challenger may replace the incumbent when the
   * incumbent is no longer producing voice energy within the SHORT
   * VOICE_ENERGY_GATE_MS window (the previous speaker stopped / paused; RMS
   * is not comparable across devices), or when it is still producing voice
   * and the challenger has a real relative-energy advantage (same-talker dual
   * pickup prefers the louder mic instead of letting the latest onset
   * ping-pong every sentence). The 1.2 s VOICE_HOLD_MS never blocks this.
   */
  private pickConfirmedChallenger(incumbent: ClientConnection, now: number): ClientConnection | null {
    const incumbentStillSpeaking = this.isVoiceActive(incumbent, now)
      && incumbent.lastVoiceAt !== null
      && now - incumbent.lastVoiceAt <= VOICE_ENERGY_GATE_MS
      // A steadySignal incumbent is noise, not a talker: it must not hold the
      // relative-energy gate (nor wait out its 200 ms window) against a
      // confirmed challenger. The confirmed challenger takes over immediately;
      // the steady stream keeps flowing only until that handover.
      && incumbent.steadySignal !== true;
    const incumbentRms = incumbent.speechRms ?? 0;
    let best: ClientConnection | null = null;
    let bestRms = 0;
    for (const conn of this.conns) {
      if (conn === incumbent || conn.closed || this.isConnectionEffectivelyMuted(conn)) continue;
      if (conn.steadySignal === true) continue;
      if (!this.challengeIsConfirmed(conn, now)) continue;
      const mean = this.challengeMeanRms(conn);
      if (incumbentStillSpeaking && mean < incumbentRms * VOICE_CHALLENGER_ENERGY_ADVANTAGE) {
        // M1: rejected only because the incumbent is still picking up the same
        // talker louder; bound what would be replayed when it later hands over.
        this.tightenGateBlockedChallengerPreroll(conn, incumbent);
        continue;
      }
      if (best === null || mean > bestRms || (mean === bestRms && conn.connId > best.connId)) {
        best = conn;
        bestRms = mean;
      }
    }
    return best;
  }

  /**
   * Change the selected source, reset stale challenges, and hand off its
   * pre-roll exactly once. Returns true when the selection actually changed
   * (in which case a tailored state frame was broadcast to every connection).
   */
  private setSelectedConnection(
    next: ClientConnection | null,
    now: number,
    broadcast: boolean = true,
    event?: {
      reason: GatewayArbitrationEventReason;
      subject: ClientConnection | null;
      incumbent: ClientConnection | null;
      from?: number | null;
    },
  ): boolean {
    if (this.selectedConn === next) return false;
    const previous = this.selectedConn;
    const from = event?.from !== undefined
      ? event.from
      : event?.incumbent != null
        ? event.incumbent.connId
        : previous?.connId ?? null;
    this.selectedConn = next;
    // Any real selection change ends the steady-held filler role.
    this.steadyHeldConn = null;
    // Capture the decision while the candidate's challenge evidence still
    // exists (challenge is cleared as part of the handover below).
    if (event !== undefined) {
      this.pushArbitrationEvent(event.reason, from, next?.connId ?? null, event.subject, event.incumbent, now);
    }
    for (const conn of this.conns) {
      if (conn !== next) conn.challenge = null;
    }
    if (next !== null) {
      // M1: a challenger that was held back by the energy gate while its audio
      // overlapped the incumbent's forwarded audio must not replay more than
      // the newest 200 ms, even if another frame arrived after the last
      // rejection trim (challenge is cleared below).
      const overlapTrimmed = next.challenge !== null && next.challenge !== undefined
        && next.challenge.prerollOverlapTrimmed === true;
      next.challenge = null;
      this.arbitrationSwitchCount += 1;
      this.arbitrationLastSwitchAt = now;
      if (overlapTrimmed) {
        this.trimUplinkPreroll(next, VOICE_ENERGY_GATE_MS, VOICE_PREROLL_MAX_FRAMES, false);
      }
      this.flushConnectionPreroll(next);
    }
    // UI: announce the new uplink source to every connection (tailored state
    // frames carrying only connection ids + mode — no addresses/device names).
    // Selection changes are rare (arbitration hand-offs), so this is not a hot
    // path; clients use it to show "本机正在上行" vs "另一台设备正在上行".
    if (broadcast) this.broadcastCurrentHostState();
    return true;
  }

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
  private refreshArbitration(now: number, broadcast: boolean = true): boolean {
    const previous = this.selectedConn;
    let next = previous;
    let staleReason: GatewayArbitrationEventReason | null = null;
    if (next !== null && (next.closed || !this.conns.has(next))) {
      staleReason = 'closed';
      next = null;
    } else if (next !== null && this.isConnectionEffectivelyMuted(next)) {
      staleReason = 'muted';
      next = null;
    }
    const unmuted: ClientConnection[] = [];
    for (const conn of this.conns) {
      if (conn.closed || this.isConnectionEffectivelyMuted(conn)) continue;
      unmuted.push(conn);
    }
    if (unmuted.length === 1) {
      const unique = unmuted[0]!;
      if (next !== unique) {
        return this.setSelectedConnection(unique, now, broadcast, {
          reason: 'single-auto',
          subject: unique,
          incumbent: next ?? previous,
        });
      }
      // next === unique: H1 always reports the sole unmuted connection as the
      // source, even if it was previously a steady-held filler.
      if (this.steadyHeldConn !== null) {
        const wasHeld = this.steadyHeldConn === next;
        this.steadyHeldConn = null;
        if (wasHeld) {
          this.pushArbitrationEvent('single-auto', null, next.connId, next, next, now);
          if (broadcast) this.broadcastCurrentHostState();
          return true;
        }
      }
      return false;
    } else if (unmuted.length === 0) {
      if (previous !== null) {
        return this.setSelectedConnection(null, now, broadcast, {
          reason: staleReason ?? 'released',
          subject: null,
          incumbent: previous,
        });
      }
      if (this.steadyHeldConn !== null) this.steadyHeldConn = null;
      return false;
    } else {
      // Multi-connection arbitration (>=2 unmuted).
      if (next === null) {
        const initial = this.pickInitialSelection(now);
        if (initial === null) {
          if (this.steadyHeldConn !== null) this.steadyHeldConn = null;
          if (staleReason !== null && previous !== null) {
            return this.setSelectedConnection(null, now, broadcast, {
              reason: staleReason,
              subject: null,
              incumbent: previous,
            });
          }
          return false;
        }
        return this.setSelectedConnection(initial, now, broadcast, {
          reason: 'initial',
          subject: initial,
          incumbent: staleReason !== null ? previous : null,
        });
      }
      // C: keep the incumbent (even lastVoiceAt===null) until a CONFIRMED
      // challenger replaces it. A second connection opening never triggers a
      // re-election just because the incumbent has no voice evidence yet.
      const challenger = this.pickConfirmedChallenger(next, now);
      if (challenger !== null) {
        return this.setSelectedConnection(challenger, now, broadcast, {
          reason: 'challenger-confirmed',
          subject: challenger,
          incumbent: next,
        });
      }
      // D: a connection whose voice evidence is only the dense stationary
      // warm-up (no dynamicSpeechEver) must not keep the reported source when
      // it becomes steadySignal. It may keep forwarding as a filler (no
      // >=400 ms Host hole) and is never released here; only UI/diagnostics
      // stop naming it as the uplink source. It resumes as the source as soon
      // as real dynamic voice evidence returns, and a confirmed challenger
      // always takes over immediately (steady is exempt from the energy gate).
      const hold = next.dynamicSpeechEver !== true
        && (next.steadySignal === true || next.steadyWarmupOnly === true || this.steadyHeldConn === next);
      if (hold) {
        if (this.steadyHeldConn !== next) {
          const wasEffective = this.effectiveSelectedConnection() === next;
          this.steadyHeldConn = next;
          if (wasEffective) {
            this.pushArbitrationEvent('steady-held', next.connId, null, next, next, now);
            if (broadcast) this.broadcastCurrentHostState();
            return true;
          }
        }
        return false;
      }
      if (this.steadyHeldConn === next) {
        this.steadyHeldConn = null;
        this.pushArbitrationEvent('initial', null, next.connId, next, next, now);
        if (broadcast) this.broadcastCurrentHostState();
        return true;
      }
      if (this.steadyHeldConn !== null) this.steadyHeldConn = null;
      return false;
    }
  }

  /** Forget a connection's voice activity/challenges and discard unforwarded pre-roll. */
  private clearConnectionVoiceState(conn: ClientConnection): void {
    conn.lastVoiceAt = null;
    conn.voiceOnsetAt = null;
    conn.speechRms = null;
    // L2: forget the dynamics window / floor / last-frame classification so a
    // reconnect, unmute or mute cannot inherit pre-mute history. Cumulative
    // call counters (voiceFrames / classifiedAsNoiseFrames) are kept.
    conn.rmsHistory = [];
    conn.rmsHistoryAudioMs = [];
    conn.rmsHistoryAt = [];
    conn.steadySignal = false;
    conn.steadySignalSince = null;
    conn.dynamicSpeechEver = false;
    conn.steadyWarmupOnly = false;
    conn.warmupVoicePending = 0;
    conn.voiceSummary = emptyVoiceSummary();
    conn.noiseFloorRms = 0;
    conn.noiseFloorUpdatedAt = null;
    conn.lastRms = null;
    conn.lastRmsStdDev = 0;
    conn.lastRmsCv = 0;
    conn.lastCrestFactor = 0;
    conn.lastVoiceClass = 'none';
    conn.lastNoiseReason = 'none';
    conn.voiceThresholdRms = null;
    conn.challenge = null;
    if (Array.isArray(conn.preroll)) conn.preroll.length = 0;
    else (conn as { preroll: UplinkPrerollFrame[] }).preroll = [];
  }

  /** Broadcast the current host call state tailored to each receiving connection. */
  private broadcastCurrentHostState(): void {
    try {
      const status = this.readHostCallStatus();
      this.broadcastState(status.state, status.info);
    } catch (error) {
      this.logError('state broadcast failed', error);
    }
  }

  /**
   * Per-connection mute (WebSocket `mute` frame): affects only this socket's
   * uplink. Idempotent for mute/voice state: repeating the current state
   * changes nothing (so an Android socket-open `muted:false` only ever
   * restates its own default and never touches another connection's mute),
   * but the sending connection STILL gets a fresh tailored `state` frame back
   * so reconnect re-reports / duplicate frames settle the client's pending
   * mute request. No broadcast to other connections and no global-layer change.
   */
  private setConnectionMuted(conn: ClientConnection, muted: boolean): void {
    if (conn.closed) return;
    if (conn.muted === muted) {
      // Hardening: acknowledge every mute frame, even an idempotent repeat.
      try {
        const status = this.readHostCallStatus();
        this.sendControl(conn, this.stateFrame(status.state, status.info, conn), 'important');
      } catch (error) {
        this.logError('idempotent mute state acknowledgement failed', error);
      }
      return;
    }
    conn.muted = muted;
    if (muted) {
      // A muted connection is not a voice source; forget its activity/preroll
      // so it cannot be picked again on unmute until it really produces voice.
      this.clearConnectionVoiceState(conn);
    }
    // L5: refreshArbitration already broadcast a state frame when the source
    // changed (setSelectedConnection); only send the acknowledgement broadcast
    // here when it did not, so one mute never duplicates the state frame.
    const selectionChanged = this.refreshArbitration(Date.now());
    if (!selectionChanged) this.broadcastCurrentHostState();
    this.notifyHostUplinkDiagnostics();
    this.reportMuteState();
  }

  /**
   * H4 explicit GLOBAL mute layer (legacy HTTP /control/mute, RPC call.mute via
   * the manager bridge). It gates every current AND future connection without
   * touching any connection's explicit WS mute: unmuting the global layer
   * never clears a microphone that its own device explicitly muted.
   */
  private setGlobalMuted(muted: boolean, broadcast: boolean): void {
    this.globalMuted = muted === true;
    if (this.globalMuted) {
      for (const conn of this.conns) this.clearConnectionVoiceState(conn);
    }
    // L5: when global mute (or its lift) changes the selected source and the
    // caller asked for a broadcast, refreshArbitration → setSelectedConnection
    // already sent exactly one state frame to every connection; never send the
    // same frame twice. With broadcast=false the caller (manager state
    // notification / legacy HTTP handler) broadcasts, so the gateway stays
    // silent here.
    const selectionChanged = this.refreshArbitration(Date.now(), broadcast);
    if (broadcast && !selectionChanged) this.broadcastCurrentHostState();
    this.notifyHostUplinkDiagnostics();
    this.reportMuteState();
  }

  /**
   * Bind the listeners and subscribe to host events. Idempotent: later calls
   * return the same promise. Rejects if the gateway was disposed or if the
   * mandatory loopback listener cannot bind (in which case everything started
   * so far is closed). A failure to bind the optional second Tailscale
   * listener does NOT reject: the gateway degrades to loopback-only so the
   * desktop local-audio path keeps working, and logs a warning.
   */
  start(): Promise<GatewayAddress[]> {
    if (this.disposed) return Promise.reject(new Error('RemoteGateway has been disposed'));
    if (this.starting !== null) return this.starting;
    const raw = this.doStart();
    this.startRaw = raw;
    const wrapped = raw.catch(async (error: unknown) => {
      this.starting = null;
      try {
        await this.runDispose();
      } catch {
        /* ignore cleanup failure, rethrow original */
      }
      throw error;
    });
    this.starting = wrapped;
    void wrapped.then(
      () => { if (this.startRaw === raw) this.startRaw = null; },
      () => { if (this.startRaw === raw) this.startRaw = null; },
    );
    return this.starting;
  }

  /**
   * Close every WebSocket and HTTP listener, unsubscribe host callbacks and
   * clear all timers. Safe to call multiple times and before start().
   */
  dispose(): Promise<void> {
    return this.runDispose();
  }

  /**
   * Dispose implementation shared by `dispose()` and the failed-start path:
   * wait for an in-flight doStart() to settle (it notices `disposed` after
   * every await, closes any server it just created and rejects) before
   * tearing down whatever was actually bound.
   */
  private runDispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = (async () => {
      const raw = this.startRaw;
      if (raw !== null) {
        try {
          await raw;
        } catch {
          /* a start aborted by dispose rejects; its partial resources are closed below */
        }
      }
      await this.doDispose();
    })();
    return this.disposePromise;
  }

  // -------------------------------------------------------------------------
  // Start / dispose internals
  // -------------------------------------------------------------------------

  private async doStart(): Promise<GatewayAddress[]> {
    this.wss = new WebSocketServerCtor({
      noServer: true,
      perMessageDeflate: false,
      clientTracking: false,
      maxPayload: this.maxWsPayloadBytes,
      handleProtocols: (protocols: Set<string>): string | false => {
        if (protocols.has(WS_SUBPROTOCOL)) return WS_SUBPROTOCOL;
        const first = protocols.values().next().value;
        return typeof first === 'string' ? first : false;
      },
    });
    this.attachHost();

    // Loopback is always bound first; with port 0 the OS picks a free port
    // which the optional Tailscale listener then reuses on its own interface.
    const loopback = http.createServer();
    this.configureHttpServer(loopback);
    const port = await listenHttp(loopback, this.configuredPort, LOOPBACK_HOST);
    if (this.disposed) {
      await closeHttpServer(loopback);
      throw new Error('RemoteGateway was disposed during start');
    }
    this.boundPort = port;
    this.listeners.push({ address: LOOPBACK_HOST, port, server: loopback });

    if (this.tailscaleEnabled && this.tailscaleAddress !== null) {
      const address = this.tailscaleAddress;
      const extra = http.createServer();
      this.configureHttpServer(extra);
      try {
        const extraPort = await listenHttp(extra, port, address);
        if (this.disposed) {
          await closeHttpServer(extra);
          throw new Error('RemoteGateway was disposed during start');
        }
        this.listeners.push({ address, port: extraPort, server: extra });
        this.tailscaleActiveFlag = true;
      } catch (error) {
        this.tailscaleActiveFlag = false;
        if (this.disposed) {
          await closeHttpServer(extra);
          throw new Error('RemoteGateway was disposed during start');
        }
        // Degrade gracefully: keep the already-bound loopback listener (desktop
        // local audio + loopback control keep working) and report Tailscale as
        // disabled instead of failing the whole gateway start.
        const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
        this.logger?.warn?.('dsh-moss-concertante gateway: tailscale listener bind failed; continuing with loopback only (tailscaleEnabled: false)', {
          error: errorName(error),
          ...(code === undefined ? {} : { code }),
        });
        await closeHttpServer(extra);
      }
    }
    if (this.disposed) throw new Error('RemoteGateway was disposed during start');

    this.recheckTimer = setInterval(() => {
      this.recheckConnections().catch((error: unknown) => {
        this.logError('token recheck cycle failed', error);
      });
    }, this.tokenRecheckIntervalMs);
    this.recheckTimer.unref?.();
    if (this.tokenLivenessSweepMs > 0) {
      this.livenessTimer = setInterval(() => {
        try {
          this.sweepTokenConnections(Date.now());
        } catch (error) {
          this.logError('token liveness sweep failed', error);
        }
      }, this.tokenLivenessSweepMs);
      this.livenessTimer.unref?.();
    }
    return this.addresses;
  }

  private configureHttpServer(server: http.Server): void {
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      void this.handleRequest(req, res);
    });
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.handleUpgrade(req, socket, head);
    });
    server.on('clientError', (_error: Error, socket: Duplex) => {
      try {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        else socket.destroy();
      } catch {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
    });
    server.on('error', (error: Error) => {
      this.logger?.warn?.('dsh-moss-concertante gateway: http server error', { error: errorName(error) });
    });
  }

  private attachHost(): void {
    const host = this.host;
    const add = (disposer: unknown): void => {
      if (typeof disposer === 'function') this.hostDisposers.push(disposer as () => void);
    };
    add(host.onAudioOut((chunk: AudioOutChunk) => {
      try {
        this.broadcastAudio(chunk);
      } catch (error) {
        this.logError('audio broadcast failed', error);
      }
    }));
    add(host.onTranscript((line: TranscriptLine) => {
      this.handleHostTranscript(line);
    }));
    // H-1: standalone `audioEnd` for runs whose final carrier chunk was already
    // flushed at `response.audio.done` (scopeEnd:true). The Host port exposes
    // this as an optional hook so older hosts keep working; it is read through
    // a local structural type (ports.ts is intentionally host-agnostic).
    const hostWithRunAudioEnd = this.host as GatewayHostPort & {
      onRunAudioEnd?: (cb: (info: { runId: string }) => void) => (() => void) | void;
    };
    if (typeof hostWithRunAudioEnd.onRunAudioEnd === 'function') {
      try {
        const disposeRunEnd = hostWithRunAudioEnd.onRunAudioEnd((info) => {
          try {
            this.broadcastAudioEnd(info !== null && typeof info === 'object' && typeof info.runId === 'string' ? info.runId : '');
          } catch (error) {
            this.logError('audioEnd broadcast failed', error);
          }
        });
        if (typeof disposeRunEnd === 'function') this.hostDisposers.push(disposeRunEnd);
      } catch (error) {
        this.logError('subscribing to run audio end failed', error);
      }
    }
    add(host.onStateChange((state: CallState, info?: HostStateInfo) => {
      // Gateway uplink diagnostics are per Host call: a new call enters
      // `connecting` (never `reconnecting`, which is a socket retry inside the
      // same call), so reset the aggregate/per-connection counters there.
      if (state === 'connecting' && this.lastHostState !== 'connecting' && this.lastHostState !== 'reconnecting') {
        this.resetUplinkDiagnostics();
      }
      if (typeof state === 'string') this.lastHostState = state;
      // Captions belong to one Host call. Entering `connecting` starts a new call and
      // `idle`/`offline`/`error` ends the old one, so the replay buffer is cleared at both
      // boundaries and a later call can never resurrect old captions.
      if (state === 'connecting' || state === 'idle' || state === 'offline' || state === 'error') {
        this.recentTranscripts.length = 0;
        this.recentTranscriptMeta.length = 0;
        this.recentTranscriptsCallId = undefined;
      }
      if (typeof state === 'string') this.broadcastState(state, info);
      // Credential reminders are cleared through several host paths (save,
      // delete, backend-read toggle, dismiss, expiry). All of them notify
      // state listeners, so reconcile the reminder set on every state change.
      try {
        this.syncCredentialRequests();
      } catch (error) {
        this.logError('credential reminder reconcile failed', error);
      }
    }));
    add(host.onInteractionNew((req: InteractionRequest) => {
      if (req !== null && typeof req === 'object') this.broadcast({ type: 'interaction', req });
    }));
    add(host.onInteractionResolved((requestId: string) => {
      if (typeof requestId === 'string' && requestId.length > 0) this.broadcastInteractionResolved(requestId);
    }));
    if (typeof host.onCredentialRequest === 'function') {
      try {
        add(host.onCredentialRequest(() => {
          try {
            this.syncCredentialRequests();
          } catch (error) {
            this.logError('credential reminder broadcast failed', error);
          }
        }));
      } catch (error) {
        this.logError('subscribing to credential reminders failed', error);
      }
    }
    // Explicit global mute-layer bridge (RPC `call.mute`): the manager has no
    // direct reference to this gateway, so it reaches the global layer (current
    // and future connections) through this handler. Per-connection WebSocket
    // explicit mute never uses it.
    if (typeof this.host.setConnectionMuteHandler === 'function') {
      try {
        this.host.setConnectionMuteHandler((muted: boolean) => {
          try {
            // The manager calls notifyState() right after this handler and the
            // host-state listener broadcasts targeted state frames; no second
            // broadcast here. This only sets the global layer; explicit
            // per-connection WS mutes are preserved.
            this.setGlobalMuted(muted === true, false);
          } catch (error) {
            this.logError('global mute failed', error);
          }
        });
        this.hostMuteBridgeInstalled = true;
      } catch (error) {
        this.hostMuteBridgeInstalled = false;
        this.logError('registering connection mute handler failed', error);
      }
    }
    // Seed the known set from reminders that were already pending when the
    // gateway started (no clients are connected yet; new sockets get them in
    // their reconnect snapshot).
    try {
      this.syncCredentialRequests();
    } catch (error) {
      this.logError('initial credential reminder sync failed', error);
    }
    // Immediate token revocation: close every established socket bound to the
    // revoked token instead of waiting for the periodic re-check.
    if (typeof this.tokens.onTokenRevoked === 'function') {
      try {
        const dispose = this.tokens.onTokenRevoked((tokenHash: string) => {
          this.handleTokenRevoked(tokenHash);
        });
        if (typeof dispose === 'function') this.hostDisposers.push(dispose);
      } catch (error) {
        this.logError('subscribing to token revocation failed', error);
      }
    }
  }

  /**
   * Build the `state` frame. The optional host metadata adds the call
   * generation (`callEpoch`, M-3), `callId`, and `recoverable` (M-2). Hosts
   * without the extended listener keep the historical `{type, state}` shape.
   */
  private stateFrame(state: CallState, info?: HostStateInfo, conn?: ClientConnection): Record<string, unknown> {
    const frame: Record<string, unknown> = { type: 'state', state };
    if (info !== undefined && info !== null && typeof info === 'object') {
      if (typeof info.callEpoch === 'number' && Number.isFinite(info.callEpoch)) frame.callEpoch = info.callEpoch;
      if (typeof info.callId === 'string' || info.callId === null) frame.callId = info.callId;
      frame.recoverable = info.recoverable === true;
    }
    // H4/L2: state frames are tailored to the receiving socket and never carry
    // the full connection-id -> mute map. `muted` is the EFFECTIVE uplink mute
    // for this connection, `explicitMuted` its own WS-set flag, and
    // `globalMuted` the legacy global layer. The summary lives in diagnostics
    // and the explicit HTTP GET /state response only.
    frame.globalMuted = this.globalMuted;
    if (conn !== undefined) {
      frame.connectionId = conn.connId;
      frame.explicitMuted = conn.muted === true;
      frame.muted = this.isConnectionEffectivelyMuted(conn);
      // Client-safe uplink source summary: ONLY the opaque selected connection
      // id and the mode enum. Clients compare selectedConnectionId with their
      // own connectionId; no remote address / auth kind / device label is sent.
      const selection = this.currentUplinkSelection();
      frame.uplink = {
        selectedConnectionId: selection.selectedConnectionId,
        mode: selection.mode,
      };
    }
    return frame;
  }

  /** Broadcast a `state` frame tailored to each receiving connection. */
  private broadcastState(state: CallState, info?: HostStateInfo): void {
    if (this.conns.size === 0) return;
    for (const conn of [...this.conns]) {
      if (conn.closed) continue;
      // L5: mute confirmations are state frames. They must not be shed by the
      // soft control high-water mark (still subject to the hard socket cap).
      this.sendControl(conn, this.stateFrame(state, info, conn), 'important');
    }
  }

  /**
   * Read the current call status from the optional `getCallStatus` host hook,
   * falling back to the required `getCallState` for older hosts. Returns
   * `{state, info}` so callers can build `state` frames or epoch-aware
   * responses (M-2/M-3).
   */
  private readHostCallStatus(): { state: CallState; info?: HostStateInfo; callEpoch?: number } {
    let state: CallState;
    const status = typeof this.host.getCallStatus === 'function' ? this.host.getCallStatus() : undefined;
    if (status !== undefined && status !== null && typeof status === 'object') {
      state = status.state;
      const info: { callEpoch?: number; callId?: string | null; recoverable?: boolean } = {};
      if (typeof status.callEpoch === 'number' && Number.isFinite(status.callEpoch)) info.callEpoch = status.callEpoch;
      if (typeof status.callId === 'string' || status.callId === null) info.callId = status.callId;
      info.recoverable = status.recoverable === true;
      return { state, info, ...(info.callEpoch !== undefined ? { callEpoch: info.callEpoch } : {}) };
    }
    state = this.host.getCallState();
    return { state };
  }

  private handleTokenRevoked(tokenHash: string): void {
    if (typeof tokenHash !== 'string' || tokenHash.length === 0) return;
    // Drop any cached verification outcome for the revoked token: revocation
    // must take effect immediately even when the store has no numeric epoch.
    this.tokenCache.delete(tokenHash);
    for (const conn of [...this.conns]) {
      if (conn.closed) continue;
      if (conn.authKind === 'token' && conn.tokenHash === tokenHash) this.closeUnauthorized(conn);
    }
    // Read-only /events responses bound to the same token end immediately.
    try {
      this.voiceEvents.closeByTokenHash(tokenHash);
    } catch (error) {
      this.logError('closing revoked voice event streams failed', error);
    }
  }

  private currentRevocationEpoch(): number | null {
    try {
      const epoch = this.tokens.revocationEpoch;
      return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : null;
    } catch {
      return null;
    }
  }

  /**
   * Short-lived token verification cache (L11): avoids hashing every token on
   * a burst of same-origin requests. Only used when the token store is
   * revocation-aware (numeric `revocationEpoch` and/or `onTokenRevoked`
   * notice), and every cached outcome is invalidated by an epoch change or a
   * revocation notice, so revocation stays immediate.
   */
  private tokenCacheSupported(): boolean {
    if (this.tokenVerifyCacheMs <= 0) return false;
    return this.currentRevocationEpoch() !== null || typeof this.tokens.onTokenRevoked === 'function';
  }

  private pruneTokenCache(now: number): void {
    for (const [key, entry] of this.tokenCache) {
      if (entry.expiresAt <= now) this.tokenCache.delete(key);
    }
  }

  private async verifyTokenForRequest(token: string): Promise<'valid' | 'invalid' | 'error'> {
    if (!this.tokenCacheSupported()) return this.verifyTokenSafe(token);
    const key = sha256Hex(token);
    const now = Date.now();
    const epochBefore = this.currentRevocationEpoch();
    const cached = this.tokenCache.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > now && (epochBefore === null || cached.epoch === epochBefore)) return cached.result;
      this.tokenCache.delete(key);
    }
    const detailed = await this.verifyTokenDetailed(token);
    const result = detailed.result;
    if (result === 'error') return result;
    const epochAfter = this.currentRevocationEpoch();
    // Never pin an outcome across a revocation epoch change: a revoke may have
    // landed while verifyToken was awaiting.
    if (epochBefore !== null && epochAfter !== epochBefore) return result;
    if (!this.tokenCacheSupported()) return result;
    this.pruneTokenCache(now);
    if (this.tokenCache.size >= TOKEN_VERIFY_CACHE_MAX) {
      const oldest = this.tokenCache.keys().next().value;
      if (typeof oldest === 'string') this.tokenCache.delete(oldest);
    }
    // H-2: never cache a token past its own expiresAt (short-TTL pairing tokens).
    const cacheUntil = detailed.expiresAt !== undefined
      ? Math.min(now + this.tokenVerifyCacheMs, detailed.expiresAt)
      : now + this.tokenVerifyCacheMs;
    if (cacheUntil <= now) return result;
    this.tokenCache.set(key, { result, epoch: epochAfter, expiresAt: cacheUntil });
    return result;
  }

  /** Normalized remote address of a request, used for per-source auth throttling. */
  private authSource(req: IncomingMessage): string {
    try {
      const raw = req.socket?.remoteAddress;
      const normalized = typeof raw === 'string' ? normalizeIp(raw) : '';
      return normalized.length > 0 ? normalized : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private authThrottleRemaining(source: string): number {
    const entry = this.authFailures.get(source);
    if (entry === undefined) return 0;
    const now = Date.now();
    if (entry.blockedUntil > now) return Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
    if (now - entry.windowStart > this.authFailureWindowMs) {
      this.authFailures.delete(source);
      return 0;
    }
    return 0;
  }

  private recordAuthFailure(source: string): void {
    const now = Date.now();
    let entry = this.authFailures.get(source);
    if (entry === undefined || now - entry.windowStart > this.authFailureWindowMs) {
      entry = { count: 0, windowStart: now, blockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= this.authFailureLimit) entry.blockedUntil = now + this.authFailureCooldownMs;
    // Touch insertion order so the map behaves like an LRU for eviction.
    this.authFailures.delete(source);
    this.authFailures.set(source, entry);
    while (this.authFailures.size > AUTH_FAILURE_MAP_MAX) {
      const oldest = this.authFailures.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.authFailures.delete(oldest);
    }
  }

  private clearAuthFailures(source: string): void {
    this.authFailures.delete(source);
  }

  private async doDispose(): Promise<void> {
    if (this.hostUplinkNotifyTimer !== null) {
      clearTimeout(this.hostUplinkNotifyTimer);
      this.hostUplinkNotifyTimer = null;
    }
    if (this.recheckTimer !== null) {
      clearInterval(this.recheckTimer);
      this.recheckTimer = null;
    }
    if (this.livenessTimer !== null) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    // End every read-only voice activity SSE response before tearing down the
    // host subscriptions / HTTP listeners. Each close unsubscribes its tracker
    // listener and clears its heartbeat timer synchronously.
    this.voiceEvents.closeAll();
    // Stop host events first so no new audio/state is queued during shutdown.
    const disposers = this.hostDisposers.splice(0);
    for (const dispose of disposers) {
      try {
        dispose();
      } catch (error) {
        this.logError('host disposer failed', error);
      }
    }
    if (this.hostMuteBridgeInstalled) {
      this.hostMuteBridgeInstalled = false;
      try {
        this.host.setConnectionMuteHandler?.(null);
      } catch (error) {
        this.logError('unregistering connection mute handler failed', error);
      }
    }

    const conns = [...this.conns];
    for (const conn of conns) {
      this.clearFlushTimer(conn);
      conn.pending.length = 0;
      conn.pendingPong = null;
      try {
        if (conn.ws.readyState === WS_OPEN) conn.ws.close(1001, 'gateway shutting down');
        else if (conn.ws.readyState === 0) conn.ws.terminate();
      } catch {
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }
    if (conns.length > 0) {
      await Promise.race([
        Promise.all(conns.map((conn) => conn.closedPromise)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.disposeGraceMs);
          timer.unref?.();
        }),
      ]);
    }
    for (const conn of conns) {
      if (!conn.closed) {
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
        try {
          conn.ws.removeAllListeners();
        } catch {
          /* ignore */
        }
        this.dropConnection(conn);
      }
      if (conn.closeTimer !== null) {
        clearTimeout(conn.closeTimer);
        conn.closeTimer = null;
      }
      this.clearFlushTimer(conn);
      conn.pending.length = 0;
      conn.pendingPong = null;
    }

    const listeners = this.listeners.splice(0);
    await Promise.all(listeners.map((listener) => new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        listener.server.close(() => done());
        listener.server.closeAllConnections?.();
        listener.server.closeIdleConnections?.();
      } catch {
        done();
      }
      const timer = setTimeout(done, 1000);
      timer.unref?.();
    })));

    try {
      this.wss?.close();
    } catch {
      /* ignore */
    }
    this.wss = null;
    this.boundPort = null;
    this.tailscaleActiveFlag = false;
    this.knownCredentialRequests.clear();
    this.tokenCache.clear();
    this.authFailures.clear();
  }

  // -------------------------------------------------------------------------
  // Logging
  // -------------------------------------------------------------------------

  private logError(message: string, error: unknown): void {
    this.logger?.warn?.(`dsh-moss-concertante gateway: ${message}`, { error: errorName(error) });
  }

  // -------------------------------------------------------------------------
  // Authentication helpers
  // -------------------------------------------------------------------------

  private async verifyTokenSafe(token: string): Promise<'valid' | 'invalid' | 'error'> {
    return (await this.verifyTokenDetailed(token)).result;
  }

  /** Verify a presented token; a valid record's `expiresAt` lets the cache stop at expiry (H-2). */
  private async verifyTokenDetailed(token: string): Promise<{ result: 'valid' | 'invalid' | 'error'; expiresAt?: number }> {
    try {
      const record = await this.tokens.verifyToken(token);
      if (!record) return { result: 'invalid' };
      // Pairing tokens (QR, short-lived) are credentials for POST /pairing/redeem
      // ONLY. They never authenticate normal HTTP endpoints, the /audio
      // WebSocket or an established connection; those all require a device token.
      // Legacy records without `kind` are treated as device tokens.
      if (record.kind === 'pairing') return { result: 'invalid' };
      return typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt)
        ? { result: 'valid', expiresAt: record.expiresAt }
        : { result: 'valid' };
    } catch (error) {
      this.logError('token verification failed', error);
      return { result: 'error' };
    }
  }

  private isSourceAllowed(req: IncomingMessage): boolean {
    if (this.sourceAllowlist.size === 0) return true;
    const raw = req.socket.remoteAddress;
    if (typeof raw !== 'string' || raw.length === 0) return false;
    return this.sourceAllowlist.has(normalizeIp(raw));
  }

  /**
   * Optional Origin allowlist (defence in depth). Native clients and
   * non-browser callers do not send Origin and remain allowed; a browser
   * Origin must be explicitly listed when the allowlist is configured.
   */
  private isOriginAllowed(req: IncomingMessage): boolean {
    if (this.allowedOrigins.size === 0) return true;
    const raw = req.headers.origin;
    if (raw === undefined) return true;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && this.allowedOrigins.has(value.trim().toLowerCase());
  }
  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private acceptJsonContentType(req: IncomingMessage, res: ServerResponse): boolean {
    const raw = req.headers['content-type'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    const mediaType = typeof value === 'string' ? (value.split(';', 1)[0] ?? '').trim().toLowerCase() : '';
    if (mediaType !== 'application/json') {
      try {
        req.resume();
      } catch {
        /* ignore */
      }
      this.sendError(res, 415, 'unsupported-media-type', 'Content-Type 必须为 application/json', { close: true });
      return false;
    }
    return true;
  }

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
  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extra?: { close?: boolean; headers?: Record<string, string> },
  ): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    let body: string;
    try {
      body = JSON.stringify(payload);
    } catch {
      status = 500;
      body = JSON.stringify({ ok: false, error: { code: 'internal', message: '响应序列化失败' } });
    }
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    // Close unless a caller explicitly opts out; only successful GET /state does.
    if (extra?.close !== false) headers.Connection = 'close';
    if (status === 401) headers['WWW-Authenticate'] = 'Bearer realm="moss-concertante"';
    if (extra?.headers) Object.assign(headers, extra.headers);
    try {
      res.writeHead(status, headers);
      res.end(body);
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: response write failed', { error: errorName(error) });
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  private sendError(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    extra?: { close?: boolean; headers?: Record<string, string> },
  ): void {
    // Every error path (validation, auth, method, 404/409/501/502, ...) retires the
    // connection: a non-2xx response must never leave a reusable socket behind.
    this.sendJson(res, status, { ok: false, error: { code, message } }, { ...extra, close: true });
  }

  private methodNotAllowed(res: ServerResponse, allow: string): void {
    this.sendError(res, 405, 'method-not-allowed', `该端点仅支持 ${allow}`, { headers: { Allow: allow } });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.disposed) {
        this.sendError(res, 503, 'service-unavailable', '网关正在关闭', { close: true });
        return;
      }
      if (!this.isSourceAllowed(req)) {
        this.sendError(res, 403, 'forbidden-source', '源地址不在网关白名单内', { close: true });
        return;
      }
      if (!this.isOriginAllowed(req)) {
        this.sendError(res, 403, 'forbidden-origin', '请求来源 (Origin) 不在网关允许列表中', { close: true });
        return;
      }
      const source = this.authSource(req);
      const throttled = this.authThrottleRemaining(source);
      if (throttled > 0) {
        this.sendError(res, 429, 'too-many-requests', `认证失败次数过多，请在 ${throttled} 秒后重试`, {
          close: true,
          headers: { 'Retry-After': String(throttled) },
        });
        return;
      }
      const presented = parseBearerHeader(req.headers.authorization);
      const url = parseUrl(req.url);
      const method = (req.method ?? 'GET').toUpperCase();
      // POST /pairing/redeem is the ONLY endpoint that accepts a short-lived
      // pairing token (as its own Bearer), because at that moment the phone
      // does not have a device token yet. It is answered before the
      // device-token gate below; every other route keeps that gate unchanged.
      if (url !== null && url.pathname === PAIRING_REDEEM_PATH && method === 'POST') {
        await this.handlePairingRedeemRequest(req, res, presented, source);
        return;
      }
      const verified = presented !== null && (await this.verifyTokenForRequest(presented)) === 'valid';
      if (this.disposed) {
        this.sendError(res, 503, 'service-unavailable', '网关正在关闭', { close: true });
        return;
      }
      if (!verified) {
        if (presented !== null) this.recordAuthFailure(source);
        this.sendError(res, 401, 'unauthorized', '缺少或无效的 Bearer 令牌', { close: true });
        return;
      }
      this.clearAuthFailures(source);
      if (url === null) {
        this.sendError(res, 400, 'bad-request', '非法请求路径', { close: true });
        return;
      }
      const path = url.pathname;
      // Non-POST methods on the redeem path fall through the device-token gate
      // above (so unauthenticated calls are still 401, like every other route).
      if (path === PAIRING_REDEEM_PATH) return this.methodNotAllowed(res, 'POST');

      if (path === '/state') {
        if (method !== 'GET') return this.methodNotAllowed(res, 'GET');
        let state: CallState;
        try {
          state = this.host.getCallState();
        } catch (error) {
          this.logError('getCallState failed', error);
          this.sendError(res, 500, 'internal', '无法读取当前通话状态');
          return;
        }
        // HTTP is stateless: there is no "own connection" here. This explicit
        // query is the place for the full diagnostic mute summary (WS state
        // frames carry only the receiver's own effective/explicit mute).
        this.sendJson(res, 200, {
          state,
          globalMuted: this.globalMuted,
          mutedConnections: this.mutedConnectionsSnapshot(),
        }, { close: false });
        return;
      }

      if (path === '/interactions') {
        if (method !== 'GET') return this.methodNotAllowed(res, 'GET');
        let pending: InteractionRequest[];
        try {
          const value = this.host.pendingInteractions();
          if (!Array.isArray(value)) throw new TypeError('pendingInteractions() did not return an array');
          pending = value;
        } catch (error) {
          this.logError('pendingInteractions failed', error);
          this.sendError(res, 500, 'internal', '无法读取待处理交互');
          return;
        }
        this.sendJson(res, 200, { interactions: pending }, { close: true });
        return;
      }

      const answerMatch = /^\/interactions\/([^/]+)\/answer$/.exec(path);
      if (answerMatch !== null) {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        const rawId = answerMatch[1];
        if (rawId === undefined) return this.sendError(res, 400, 'bad-request', '缺少 requestId');
        await this.handleAnswerRequest(req, res, rawId);
        return;
      }

      if (path === '/credentials') {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        await this.handleCredentialsRequest(req, res);
        return;
      }

      if (path === '/control/mute') {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        await this.handleMuteRequest(req, res);
        return;
      }

      if (path === '/control/interrupt') {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        await this.handleInterruptRequest(req, res);
        return;
      }

      if (path === '/control/call.start') {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        await this.handleCallStartRequest(req, res);
        return;
      }

      if (path === '/control/call.stop') {
        if (method !== 'POST') return this.methodNotAllowed(res, 'POST');
        await this.handleCallStopRequest(req, res);
        return;
      }

      if (path === '/events') {
        if (method !== 'GET') return this.methodNotAllowed(res, 'GET');
        this.handleVoiceEventsRequest(res, presented);
        return;
      }

      this.sendError(res, 404, 'not-found', '未知端点');
    } catch (error) {
      if (error instanceof HttpError) {
        this.sendError(res, error.status, error.code, error.message);
        return;
      }
      this.logError('request handler failed', error);
      if (!res.headersSent) this.sendError(res, 500, 'internal', '网关内部错误', { close: true });
      else {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** Throw a 503 HttpError when the gateway started disposing while a handler awaited. */
  private assertNotDisposed(): void {
    if (this.disposed) throw new HttpError(503, 'service-unavailable', '网关正在关闭');
  }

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
  private handleVoiceEventsRequest(res: ServerResponse, token: string | null): void {
    if (token === null) {
      this.sendError(res, 401, 'unauthorized', '缺少或无效的 Bearer 令牌');
      return;
    }
    const host = this.host;
    if (typeof host.onVoiceActivity !== 'function' || typeof host.getVoiceActivitySnapshot !== 'function') {
      this.sendError(res, 501, 'voice-events-unavailable', '当前宿主未提供只读语音状态流');
      return;
    }
    try {
      this.voiceEvents.open(host as unknown as VoiceActivitySource, res, { token, tokenHash: sha256Hex(token) });
    } catch (error) {
      this.logError('voice events stream failed', error);
      if (!res.headersSent) this.sendError(res, 500, 'internal', '网关内部错误');
      else {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    }
  }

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
  private async handlePairingRedeemRequest(
    req: IncomingMessage,
    res: ServerResponse,
    presented: string | null,
    source: string,
  ): Promise<void> {
    if (presented === null) {
      this.sendError(res, 401, 'invalid-token', '缺少配对令牌（Authorization: Bearer <配对令牌>）');
      return;
    }
    // Validate the optional body BEFORE touching the token: a malformed
    // request must never consume a valid pairing token. Body: empty/absent,
    // `{}` or `{"label":"..."}`.
    let label: string | undefined;
    const rawContentType = req.headers['content-type'];
    const declaredRaw = req.headers['content-length'];
    const declared = typeof declaredRaw === 'string' ? Number(declaredRaw) : 0;
    const chunked = req.headers['transfer-encoding'] !== undefined;
    const maybeBody = (Number.isFinite(declared) && declared > 0) || chunked;
    if (maybeBody || rawContentType !== undefined) {
      if (!this.acceptJsonContentType(req, res)) return;
      let body: unknown;
      try {
        body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
      } catch (error) {
        if (error instanceof HttpError && error.code === 'invalid-json') {
          throw new HttpError(400, 'bad-request', '请求体必须是 JSON 对象');
        }
        throw error;
      }
      this.assertNotDisposed();
      if (body !== undefined) {
        if (!isRecord(body)) throw new HttpError(400, 'bad-request', '请求体必须为 JSON 对象');
        if (body.label !== undefined && body.label !== null) {
          if (typeof body.label !== 'string') throw new HttpError(400, 'bad-request', 'label 必须是字符串');
          const trimmed = body.label.trim();
          if (trimmed.length === 0) throw new HttpError(400, 'bad-request', 'label 不能为空');
          if (Array.from(trimmed).length > 128) throw new HttpError(400, 'bad-request', 'label 最长 128 个字符');
          if (/[\u0000-\u001f\u007f]/u.test(trimmed)) throw new HttpError(400, 'bad-request', 'label 不能包含控制字符');
          label = trimmed;
        }
      }
    }
    if (this.disposed) {
      this.sendError(res, 503, 'service-unavailable', '网关正在关闭', { close: true });
      return;
    }
    const redeem = this.tokens.redeemPairingToken;
    if (typeof redeem !== 'function') {
      this.logError('pairing redeem unavailable', new Error('TokenPort.redeemPairingToken is not implemented'));
      throw new HttpError(500, 'internal', '令牌存储不支持配对兑换');
    }
    let redeemed: unknown;
    try {
      redeemed = await redeem.call(this.tokens, presented, label !== undefined ? { label } : {});
    } catch (error) {
      if (this.disposed) throw new HttpError(503, 'service-unavailable', '网关正在关闭');
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
      if (code === 'already-consumed') {
        this.sendError(res, 410, 'already-consumed', '该配对令牌已兑换过，请重新扫码配对');
        return;
      }
      if (PAIRING_REDEEM_INVALID_CODES.has(code)) {
        this.recordAuthFailure(source);
        this.sendError(res, 401, 'invalid-token', '配对令牌无效、已过期或已吊销，请重新扫码配对');
        return;
      }
      this.logError('redeemPairingToken failed', error);
      throw new HttpError(500, 'internal', '兑换设备令牌失败');
    }
    if (this.disposed) {
      this.sendError(res, 503, 'service-unavailable', '网关正在关闭', { close: true });
      return;
    }
    if (!isRecord(redeemed) || typeof redeemed.token !== 'string' || redeemed.token.length === 0 || !isRecord(redeemed.record)) {
      this.logError('redeemPairingToken returned an invalid result', new Error('invalid redeem result'));
      throw new HttpError(500, 'internal', '兑换设备令牌失败');
    }
    const record = redeemed.record;
    if (typeof record.id !== 'string' || typeof record.label !== 'string' || typeof record.createdAt !== 'number') {
      this.logError('redeemPairingToken returned an invalid record', new Error('invalid redeem record'));
      throw new HttpError(500, 'internal', '兑换设备令牌失败');
    }
    this.clearAuthFailures(source);
    // Fixed success shape: device plaintext exactly once; only id/label/kind/
    // createdAt from the record (never tokenHash), and expiresAt:null (device
    // tokens do not expire). The consumed pairing record is never echoed.
    this.sendJson(res, 200, {
      ok: true,
      token: redeemed.token,
      record: {
        id: record.id,
        label: record.label,
        kind: 'device',
        createdAt: record.createdAt,
      },
      expiresAt: null,
    }, { close: true });
  }

  private async handleAnswerRequest(req: IncomingMessage, res: ServerResponse, rawId: string): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    let requestId: string;
    try {
      requestId = decodeURIComponent(rawId);
    } catch {
      throw new HttpError(400, 'bad-request', '请求路径中的 requestId 编码非法');
    }
    if (requestId.length === 0) throw new HttpError(400, 'bad-request', 'requestId 不能为空');
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
    this.assertNotDisposed();
    if (!isRecord(body)) throw new HttpError(400, 'invalid-answer', '请求体必须是 JSON 对象');
    const answer = parseInteractionAnswer(body);
    if (typeof answer === 'string') throw new HttpError(400, 'invalid-answer', answer);

    let accepted: boolean;
    try {
      accepted = this.host.answerInteraction(requestId, answer) === true;
    } catch (error) {
      this.logError('answerInteraction failed', error);
      throw new HttpError(500, 'internal', '提交交互应答失败');
    }
    if (!accepted) {
      this.sendError(res, 409, 'interaction-not-pending', '交互请求不存在、已解决，或应答不符合要求');
      return;
    }
    // The host normally reports resolution through onInteractionResolved; this
    // direct broadcast covers hosts that do not, and the dedupe set guarantees
    // clients see exactly one interactionResolved per requestId.
    this.broadcastInteractionResolved(requestId);
    this.sendJson(res, 200, { ok: true, requestId, accepted: true }, { close: true });
  }

  private async handleCredentialsRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.credentialsBodyLimitBytes);
    this.assertNotDisposed();
    if (!isRecord(body)) throw new HttpError(400, 'bad-request', '请求体必须是 JSON 对象');
    const ref = body.ref;
    const value = body.value;
    const allowBackendModelRead = body.allowBackendModelRead;
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
      throw new HttpError(400, 'invalid-ref', 'ref 必须匹配 ^[A-Za-z_][A-Za-z0-9_]*$（最长 128 字符）');
    }
    if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0) {
      throw new HttpError(400, 'invalid-value', 'value 必须是非空字符串');
    }
    if (value.length > 8192) throw new HttpError(400, 'invalid-value', 'value 过长（上限 8192 字符）');
    if (allowBackendModelRead !== undefined && typeof allowBackendModelRead !== 'boolean') {
      throw new HttpError(400, 'bad-request', 'allowBackendModelRead 必须是布尔值');
    }
    try {
      if (allowBackendModelRead === undefined) await this.host.setCredential(ref, value);
      else await this.host.setCredential(ref, value, allowBackendModelRead);
    } catch (error) {
      if (this.disposed) throw new HttpError(503, 'service-unavailable', '网关正在关闭');
      const info = describeCredentialError(error, value);
      this.logger?.warn?.('dsh-moss-concertante gateway: setCredential rejected', { code: info.code });
      this.sendError(res, info.status, info.code, info.message);
      return;
    }
    this.assertNotDisposed();
    // Fixed success shape: the submitted value is never echoed, logged, or
    // copied from whatever the host returned.
    this.sendJson(res, 200, { ok: true, ref, configured: true }, { close: true });
  }

  private async handleMuteRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
    this.assertNotDisposed();
    if (!isRecord(body) || typeof body.muted !== 'boolean') {
      throw new HttpError(400, 'bad-request', '请求体必须为 {"muted": boolean}');
    }
    const muted = body.muted;
    try {
      // Explicit GLOBAL mute layer: unlike the per-connection WS `mute` frame
      // this legacy control endpoint sets the global layer for current and
      // future connections, never touching explicit per-connection mutes.
      // With the production host bridge installed, host.mute() makes the
      // manager invoke our registered handler (sets the layer without
      // broadcasting); the manager's state notification that follows
      // broadcasts the per-connection state frames. Hosts without the bridge
      // (older/fake hosts) still get their legacy `mute` call, and the gateway
      // sets its own global layer directly.
      if (!this.hostMuteBridgeInstalled) this.setGlobalMuted(muted, false);
      this.host.mute(muted);
      if (!this.hostMuteBridgeInstalled) this.broadcastCurrentHostState();
    } catch (error) {
      this.logError('host.mute failed', error);
      throw new HttpError(500, 'internal', '切换静音失败');
    }
    this.sendJson(res, 200, { ok: true, muted, scope: 'all' }, { close: true });
  }

  private async handleInterruptRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
    this.assertNotDisposed();
    if (body !== undefined && !isRecord(body)) throw new HttpError(400, 'bad-request', '请求体必须为 JSON 对象');
    try {
      this.host.interrupt();
    } catch (error) {
      this.logError('host.interrupt failed', error);
      throw new HttpError(500, 'internal', '打断失败');
    }
    this.sendJson(res, 200, { ok: true }, { close: true });
  }

  /**
   * POST /control/call.start — start the single host-wide MOSS call, or join it
   * when another surface (desktop) already started it. Idempotent because
   * `host.startCall` is; `alreadyActive` only tells the caller whether this
   * request triggered the call or joined an existing one. When the host port
   * does not implement `startCall` the gateway reports 501 (never silently
   * pretends a call exists).
   */
  private async handleCallStartRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
    this.assertNotDisposed();
    if (body !== undefined && !isRecord(body)) throw new HttpError(400, 'bad-request', '请求体必须为 JSON 对象');
    let sessionId: string | undefined;
    if (isRecord(body) && body.sessionId !== undefined) {
      if (typeof body.sessionId !== 'string' || body.sessionId.trim().length === 0 || body.sessionId.length > 512) {
        throw new HttpError(400, 'bad-request', 'sessionId 必须是非空字符串（最长 512 字符）');
      }
      sessionId = body.sessionId.trim();
    }
    const host = this.host;
    if (typeof host.startCall !== 'function') {
      throw new HttpError(501, 'not-implemented', 'Host 未实现远程开始通话（startCall）');
    }
    let before: CallState;
    try {
      before = this.readHostCallStatus().state;
    } catch (error) {
      this.logError('getCallState failed', error);
      throw new HttpError(500, 'internal', '无法读取当前通话状态');
    }
    const alreadyActive = before === 'connecting' || before === 'attached' || before === 'paused' || before === 'reconnecting';
    let startedCallEpoch: number | undefined;
    let startedCallId: string | undefined;
    try {
      const started = await host.startCall(sessionId !== undefined ? { sessionId } : {});
      // GlobalVoiceManager.startCall resolves with the CallSnapshot (callEpoch +
      // callId). Fake/older hosts may return nothing; the status hook below is
      // the fallback.
      if (isRecord(started)) {
        if (typeof started.callEpoch === 'number' && Number.isFinite(started.callEpoch)) startedCallEpoch = started.callEpoch;
        if (typeof started.callId === 'string' && started.callId.length > 0) startedCallId = started.callId;
      }
    } catch (error) {
      if (this.disposed) throw new HttpError(503, 'service-unavailable', '网关正在关闭');
      this.logError('host.startCall failed', error);
      const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      const message = sanitizeHostControlMessage(detail, 'Host 无法开始通话');
      throw new HttpError(502, 'call-start-failed', message);
    }
    this.assertNotDisposed();
    let state: CallState;
    let callEpoch: number | undefined;
    let callId: string | undefined;
    try {
      const status = this.readHostCallStatus();
      state = status.state;
      callEpoch = status.callEpoch;
      if (typeof status.info?.callId === 'string' && status.info.callId.length > 0) callId = status.info.callId;
    } catch (error) {
      this.logError('getCallState failed', error);
      throw new HttpError(500, 'internal', '无法读取当前通话状态');
    }
    if (callEpoch === undefined) callEpoch = startedCallEpoch;
    if (callId === undefined) callId = startedCallId;
    this.sendJson(res, 200, {
      ok: true,
      state,
      alreadyActive,
      ...(callEpoch !== undefined ? { callEpoch } : {}),
      ...(callId !== undefined ? { callId } : {}),
    }, { close: true });
  }

  /**
   * POST /control/call.stop — a remote client hanging up its own audio does not
   * need this endpoint: without `{stopHost: true}` it NEVER calls
   * `host.stopCall`, it only reports that nothing was stopped. An explicit
   * `stopHost: true` is the only path that ends the host-wide MOSS session.
   */
  private async handleCallStopRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.acceptJsonContentType(req, res)) return;
    const body = await readJsonBody(req, GATEWAY_DEFAULTS.bodyLimitBytes);
    this.assertNotDisposed();
    if (body !== undefined && !isRecord(body)) throw new HttpError(400, 'bad-request', '请求体必须为 JSON 对象');
    const rawStopHost = isRecord(body) ? body.stopHost : undefined;
    if (rawStopHost !== undefined && typeof rawStopHost !== 'boolean') {
      throw new HttpError(400, 'bad-request', 'stopHost 必须是布尔值');
    }
    const stopHost = rawStopHost === true;
    const rawExpectedEpoch = isRecord(body) ? body.expectedEpoch : undefined;
    if (rawExpectedEpoch !== undefined && (typeof rawExpectedEpoch !== 'number' || !Number.isInteger(rawExpectedEpoch) || rawExpectedEpoch < 0)) {
      throw new HttpError(400, 'bad-request', 'expectedEpoch 必须是非负整数');
    }
    const expectedEpoch = rawExpectedEpoch as number | undefined;
    if (!stopHost) {
      let state: CallState;
      try {
        state = this.host.getCallState();
      } catch (error) {
        this.logError('getCallState failed', error);
        throw new HttpError(500, 'internal', '无法读取当前通话状态');
      }
      this.sendJson(res, 200, { ok: true, stopped: false, state }, { close: true });
      return;
    }
    const host = this.host;
    if (typeof host.stopCall !== 'function') {
      throw new HttpError(501, 'not-implemented', 'Host 未实现远程结束通话（stopCall）');
    }
    let stopped = true;
    let reason: string | undefined;
    try {
      const result = expectedEpoch !== undefined ? await host.stopCall({ expectedEpoch }) : await host.stopCall();
      if (isRecord(result) && typeof result.stopped === 'boolean') stopped = result.stopped;
      if (isRecord(result) && typeof result.reason === 'string' && result.reason.length > 0) reason = result.reason;
    } catch (error) {
      if (this.disposed) throw new HttpError(503, 'service-unavailable', '网关正在关闭');
      this.logError('host.stopCall failed', error);
      const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      throw new HttpError(502, 'call-stop-failed', sanitizeHostControlMessage(detail, 'Host 无法结束通话'));
    }
    this.assertNotDisposed();
    let state: CallState = 'idle';
    let callEpoch: number | undefined;
    try {
      const status = this.readHostCallStatus();
      state = status.state;
      callEpoch = status.callEpoch;
    } catch (error) {
      this.logError('getCallState failed', error);
    }
    this.sendJson(res, 200, {
      ok: true,
      stopped,
      ...(reason !== undefined ? { reason } : {}),
      state,
      ...(callEpoch !== undefined ? { callEpoch } : {}),
    }, { close: true });
  }

  // -------------------------------------------------------------------------
  // WebSocket upgrade / connection lifecycle
  // -------------------------------------------------------------------------

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.processUpgrade(req, socket, head).catch((error: unknown) => {
      this.logError('websocket upgrade failed', error);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
  }

  private async processUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => {
      /* closed below via the close event */
    });
    if (this.disposed) {
      rejectUpgrade(socket, 503, 'service-unavailable', '网关正在关闭');
      return;
    }
    if (!this.isSourceAllowed(req)) {
      rejectUpgrade(socket, 403, 'forbidden-source', '源地址不在网关白名单内');
      return;
    }
    if (!this.isOriginAllowed(req)) {
      rejectUpgrade(socket, 403, 'forbidden-origin', '请求来源 (Origin) 不在网关允许列表中');
      return;
    }
    const source = this.authSource(req);
    const throttled = this.authThrottleRemaining(source);
    if (throttled > 0) {
      rejectUpgrade(socket, 429, 'too-many-requests', `认证失败次数过多，请在 ${throttled} 秒后重试`);
      return;
    }
    const url = parseUrl(req.url);
    if (url === null || url.pathname !== WS_PATH) {
      rejectUpgrade(socket, 404, 'not-found', `未知 WebSocket 端点（仅支持 ${WS_PATH}）`);
      return;
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      rejectUpgrade(socket, 405, 'method-not-allowed', 'WebSocket 仅支持 GET 升级');
      return;
    }
    const candidates = wsTokenCandidates(req);
    let presented: string | null = null;
    for (const candidate of candidates) {
      const result = await this.verifyTokenForRequest(candidate);
      if (result === 'valid') {
        presented = candidate;
        break;
      }
    }
    // Desktop local audio: a short-lived one-time ticket minted by the
    // owner-only RPC control plane (`audio.ticket`). Accepted ONLY when the
    // TCP peer is loopback; remote peers must present a real Bearer token.
    let ticketAuth = false;
    if (presented === null) {
      const tickets = wsTicketCandidates(req, url);
      if (tickets.length > 0) {
        const loopback = isLoopbackAddress(normalizeIp(req.socket.remoteAddress ?? ''));
        if (!loopback) {
          rejectUpgrade(socket, 403, 'ticket-loopback-only', '音频 ticket 仅限本机回环使用；远程客户端请使用 Bearer 令牌');
          return;
        }
        for (const candidate of tickets) {
          const consumed = this.audioTickets.consume(candidate, { loopback: true });
          if (consumed.ok) {
            ticketAuth = true;
            break;
          }
        }
      }
    }
    if (this.disposed) {
      rejectUpgrade(socket, 503, 'service-unavailable', '网关正在关闭');
      return;
    }
    if (presented === null && !ticketAuth) {
      if (candidates.length > 0) this.recordAuthFailure(source);
      rejectUpgrade(socket, 401, 'unauthorized', '缺少或无效的 Bearer 令牌');
      return;
    }
    this.clearAuthFailures(source);
    const wss = this.wss;
    if (wss === null || socket.destroyed || !socket.writable) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    const acceptedToken = presented;
    const auth: { kind: 'token'; token: string } | { kind: 'ticket' } = acceptedToken !== null
      ? { kind: 'token', token: acceptedToken }
      : { kind: 'ticket' };
    try {
      wss.handleUpgrade(req, socket, head, (ws: WsLike) => {
        this.acceptConnection(ws, auth, req);
      });
    } catch (error) {
      this.logError('ws handleUpgrade failed', error);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  private acceptConnection(ws: WsLike, auth: { kind: 'token'; token: string } | { kind: 'ticket' }, req: IncomingMessage): void {
    if (this.disposed) {
      try {
        ws.close(1001, 'gateway shutting down');
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const conn: ClientConnection = {
      connId: ++this.connSeq,
      ws,
      authKind: auth.kind,
      token: auth.kind === 'token' ? auth.token : '',
      tokenHash: auth.kind === 'token' ? sha256Hex(auth.token) : '',
      remoteAddress: normalizeIp(req.socket.remoteAddress ?? ''),
      openedAt: Date.now(),
      lastInboundAt: Date.now(),
      lastLivenessProvedAt: 0,
      livenessProbe: null,
      uplink: emptyUplinkCounters(),
      lastSeq: null,
      muted: false,
      lastVoiceAt: null,
      voiceOnsetAt: null,
      noiseFloorRms: 0,
      lastRms: null,
      speechRms: null,
      voiceFrames: 0,
      rmsHistory: [],
      rmsHistoryAudioMs: [],
      rmsHistoryAt: [],
      steadySignal: false,
      steadySignalSince: null,
      dynamicSpeechEver: false,
      steadyWarmupOnly: false,
      warmupVoicePending: 0,
      voiceSummary: emptyVoiceSummary(),
      classifiedAsNoiseFrames: 0,
      lastRmsStdDev: 0,
      lastRmsCv: 0,
      lastCrestFactor: 0,
      lastVoiceClass: 'none',
      lastNoiseReason: 'none',
      noiseFloorUpdatedAt: null,
      voiceThresholdRms: null,
      challenge: null,
      preroll: [],
      lastInboundTokenCheckAt: Date.now(),
      lastSeenEpoch: this.currentRevocationEpoch(),
      pending: [],
      droppedAudioByRun: new Map(),
      pendingPong: null,
      slowClosed: false,
      closed: false,
      closedPromise,
      resolveClosed,
      inboundChain: Promise.resolve(),
      flushTimer: null,
      closeTimer: null,
    };
    this.conns.add(conn);
    // M1: a protocol pong proves the TCP path is still alive even when the
    // client sends nothing but its 2 s diagnostics heartbeat / 10 s app ping.
    ws.on('pong', () => {
      conn.lastLivenessProvedAt = Date.now();
      if (conn.livenessProbe !== null) {
        clearTimeout(conn.livenessProbe.timer);
        conn.livenessProbe = null;
      }
    });
    // fix-mute-ux: a reconnect often authenticates before the gateway has
    // noticed that the previous socket died. M1: retire an OLDER same-token
    // socket from the same remote address only when it has been silent for
    // `tokenSupersedeIdleMs` (5 s = 2.5x the 2 s heartbeat of an idle/muted
    // Android connection) OR when it fails a short WebSocket ping probe (a
    // half-open socket never answers pong). A live socket that only sends
    // heartbeats (no audio) is left untouched.
    this.supersedeStaleTokenConnections(conn, Date.now());
    // H4: a new/reconnected socket inherits the current global mute layer
    // (its own explicit mute starts false). Reporting keeps RPC state in sync.
    // Source selection happens when frames arrive (or when a peer leaves/mutes),
    // so switchCount still counts real source selections, not socket opens.
    this.reportMuteState();
    ws.on('message', (data: unknown, isBinary?: boolean) => {
      conn.inboundChain = conn.inboundChain
        .then(() => this.handleWsMessage(conn, data, isBinary === true))
        .catch((error: unknown) => {
          this.logError('websocket message handler failed', error);
          this.sendWsError(conn, 'internal', '处理消息时发生内部错误');
        });
    });
    ws.on('close', () => {
      this.dropConnection(conn);
    });
    ws.on('error', (error: unknown) => {
      this.logger?.debug?.('dsh-moss-concertante gateway: websocket error', { error: errorName(error) });
    });
    this.logger?.debug?.('dsh-moss-concertante gateway: client connected', { remote: conn.remoteAddress, auth: conn.authKind });
    this.sendSnapshot(conn);
  }

  private dropConnection(conn: ClientConnection, reason: string = 'closed'): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.pending.length = 0;
    conn.pendingPong = null;
    this.clearFlushTimer(conn);
    if (conn.closeTimer !== null) {
      clearTimeout(conn.closeTimer);
      conn.closeTimer = null;
    }
    if (conn.livenessProbe !== null) {
      clearTimeout(conn.livenessProbe.timer);
      conn.livenessProbe = null;
    }
    this.conns.delete(conn);
    // A closed connection can no longer feed MOSS. refreshArbitration releases
    // it, selects a unique remaining unmuted connection immediately, or hands
    // over to a confirmed candidate and flushes its real-audio pre-roll.
    this.refreshArbitration(Date.now());
    // Keep a bounded snapshot of the closed connection for incident review.
    this.closedUplinks.push({ ...this.uplinkConnectionSnapshot(conn, false, Date.now()), closeReason: reason });
    while (this.closedUplinks.length > 16) this.closedUplinks.shift();
    this.notifyHostUplinkDiagnostics();
    this.reportMuteState();
    conn.resolveClosed();
  }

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
  private retireOlderTokenIfDead(other: ClientConnection, newerConnId: number, now: number, allowEarlyProbe: boolean): void {
    const idleMs = Math.max(0, now - other.lastInboundAt);
    if (idleMs >= this.tokenSupersedeIdleMs) {
      this.logger?.info?.('dsh-moss-concertante gateway: retiring stale older token connection superseded by a newer socket', {
        connectionId: other.connId,
        supersededBy: newerConnId,
        idleMs: Math.round(idleMs),
      });
      this.retireStaleTokenConnection(other);
      return;
    }
    if (this.tokenLivenessProbeTimeoutMs <= 0 || other.livenessProbe !== null) return;
    if (!allowEarlyProbe && now - Math.max(other.lastInboundAt, other.lastLivenessProvedAt) < TOKEN_LIVENESS_REPROBE_MS) return;
    const ping = other.ws.ping;
    if (typeof ping !== 'function') return;
    const probeStartedAt = now;
    const timer = setTimeout(() => {
      if (other.livenessProbe !== null) other.livenessProbe = null;
      if (other.closed) return;
      // A pong that raced the timer already proved the socket alive.
      if (other.lastLivenessProvedAt >= probeStartedAt) return;
      this.logger?.info?.('dsh-moss-concertante gateway: retiring unresponsive older token connection superseded by a newer socket', {
        connectionId: other.connId,
        supersededBy: newerConnId,
        idleMs: Math.max(0, Math.round(Date.now() - other.lastInboundAt)),
        probeTimeoutMs: this.tokenLivenessProbeTimeoutMs,
      });
      this.retireStaleTokenConnection(other);
    }, this.tokenLivenessProbeTimeoutMs);
    timer.unref?.();
    other.livenessProbe = { timer };
    try {
      ping.call(other.ws);
    } catch {
      clearTimeout(timer);
      other.livenessProbe = null;
      this.retireStaleTokenConnection(other);
    }
  }

  /**
   * Retire a stale token connection that a newer socket from the same token
   * and remote address has superseded. It is removed from arbitration/uplink
   * immediately (so it cannot stay the incumbent), then closed gracefully;
   * the socket is terminated only if it ignores the close frame.
   */
  private supersedeStaleTokenConnections(fresh: ClientConnection, now: number): void {
    if (fresh.authKind !== 'token' || fresh.tokenHash.length === 0 || this.tokenSupersedeIdleMs <= 0) return;
    for (const other of [...this.conns]) {
      if (other === fresh || other.closed || other.authKind !== 'token') continue;
      if (other.tokenHash !== fresh.tokenHash || other.remoteAddress !== fresh.remoteAddress) continue;
      if (other.connId > fresh.connId) continue;
      this.retireOlderTokenIfDead(other, fresh.connId, now, true);
    }
  }

  /**
   * M2: a newer socket can start sending audio before the periodic sweep (or
   * the accept-time probe) has retired an older half-open socket that still
   * occupies arbitration. Re-run the same-token stale check on inbound frames
   * of the newer connection (called from handleWsMessage, i.e. only for
   * non-closed connections); an in-flight probe is never duplicated and a
   * recent pong suppresses re-probing, so this stays cheap at audio rate.
   */
  private recheckStaleTokenSiblings(conn: ClientConnection, now: number): void {
    if (conn.authKind !== 'token' || conn.tokenHash.length === 0 || this.tokenSupersedeIdleMs <= 0) return;
    for (const other of [...this.conns]) {
      if (other === conn || other.closed || other.authKind !== 'token') continue;
      if (other.tokenHash !== conn.tokenHash || other.remoteAddress !== conn.remoteAddress) continue;
      if (other.connId > conn.connId) continue;
      this.retireOlderTokenIfDead(other, conn.connId, now, false);
    }
  }

  /**
   * Periodic sweep for token-authenticated sockets:
   *  - no inbound frame for `tokenIdleTimeoutMs` -> dead/half-open, close;
   *  - an older same-token/same-address socket while a newer socket from that
   *    token is open -> retire it when it stayed silent for
   *    `tokenSupersedeIdleMs` or fails the WebSocket ping probe (a reconnect
   *    that overlapped the old socket's TCP death).
   * Ticket (desktop loopback) connections are exempt from both.
   */
  private sweepTokenConnections(now: number): void {
    if (this.disposed) return;
    const newestByKey = new Map<string, ClientConnection>();
    for (const conn of this.conns) {
      if (conn.closed || conn.authKind !== 'token') continue;
      const key = `${conn.tokenHash}\u0000${conn.remoteAddress}`;
      const current = newestByKey.get(key);
      if (current === undefined || conn.connId > current.connId) newestByKey.set(key, conn);
    }
    for (const conn of [...this.conns]) {
      if (conn.closed || conn.authKind !== 'token') continue;
      const idleMs = now - conn.lastInboundAt;
      if (this.tokenIdleTimeoutMs > 0 && idleMs >= this.tokenIdleTimeoutMs) {
        this.logger?.info?.('dsh-moss-concertante gateway: closing idle token connection', {
          connectionId: conn.connId,
          idleMs: Math.max(0, Math.round(idleMs)),
        });
        this.retireConnection(conn, 'idle-timeout', WS_CLOSE_TOKEN_IDLE_TIMEOUT, 'idle timeout');
        continue;
      }
      if (this.tokenSupersedeIdleMs <= 0) continue;
      const newest = newestByKey.get(`${conn.tokenHash}\u0000${conn.remoteAddress}`);
      if (newest === undefined || newest === conn || newest.closed || newest.connId <= conn.connId) continue;
      this.retireOlderTokenIfDead(conn, newest.connId, now, false);
    }
  }

  private retireStaleTokenConnection(conn: ClientConnection): void {
    this.retireConnection(conn, 'superseded', WS_CLOSE_SUPERSEDED, 'superseded by a newer connection');
  }

  /**
   * Remove a dead/stale connection from the active set immediately, send a
   * graceful close frame, and terminate only if the peer never completes the
   * close handshake within the grace period.
   */
  private retireConnection(conn: ClientConnection, reason: string, closeCode: number, closeReason: string): void {
    if (conn.closed) return;
    const ws = conn.ws;
    this.dropConnection(conn, reason);
    try {
      ws.close(closeCode, closeReason);
    } catch {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
    }, RETIRED_CONNECTION_TERMINATE_GRACE_MS);
    timer.unref?.();
  }

  private closeUnauthorized(conn: ClientConnection): void {
    if (conn.closed) return;
    this.sendWsError(conn, 'unauthorized', '令牌已吊销或失效，连接即将关闭');
    try {
      conn.ws.close(4401, 'unauthorized');
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.armCloseTimer(conn);
  }

  /** Do not let a peer that ignores the close frame keep the socket alive. */
  private armCloseTimer(conn: ClientConnection): void {
    if (conn.closeTimer !== null || conn.closed) return;
    const timer = setTimeout(() => {
      conn.closeTimer = null;
      if (!conn.closed) {
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, TOKEN_CHECK_ERROR_CLOSE_GRACE_MS);
    timer.unref?.();
    conn.closeTimer = timer;
  }

  /**
   * Close a connection whose outbound buffer reached the hard per-connection
   * limit. Unlike the audio queue (which sheds chunks), control frames must
   * not grow without bound: the slow consumer is disconnected (1013) and the
   * usual grace timer terminates it if it ignores the close frame.
   */
  private closeSlowConsumer(conn: ClientConnection): void {
    if (conn.closed) return;
    if (!conn.slowClosed) {
      conn.slowClosed = true;
      this.closedSlowConsumers += 1;
      this.logger?.warn?.('dsh-moss-concertante gateway: closing slow consumer (outbound buffer limit exceeded)', {
        remote: conn.remoteAddress,
        auth: conn.authKind,
      });
    }
    try {
      conn.ws.close(1013, 'outbound buffer limit exceeded');
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.armCloseTimer(conn);
  }

  private async recheckConnections(): Promise<void> {
    if (this.disposed || this.rechecking) return;
    this.rechecking = true;
    try {
      for (const conn of [...this.conns]) {
        if (conn.closed || this.disposed) continue;
        // Loopback ticket connections have no long-lived token to re-verify;
        // their credential was a single-use ticket consumed at the handshake.
        if (conn.authKind !== 'token') continue;
        const result = await this.verifyTokenForRequest(conn.token);
        if (result === 'invalid' && !conn.closed) this.closeUnauthorized(conn);
      }
      // Read-only /events responses are device-token authenticated as well:
      // end them as soon as the periodic re-check (or an expired cache entry)
      // reports the token invalid — the same 'invalid' rule as established
      // WebSockets; a transient verification 'error' does not cut healthy
      // streams.
      for (const eventConn of this.voiceEvents.list()) {
        if (eventConn.closed || this.disposed) continue;
        const result = await this.verifyTokenForRequest(eventConn.token);
        if (result === 'invalid' && !eventConn.closed) eventConn.close();
      }
      // Fallback reconcile for host-side reminder expiry (TTL prune) that may
      // not emit a state change: pendingCredentialRequests() prunes on read,
      // so removed reminders are broadcast as resolved on this tick.
      if (!this.disposed) {
        try {
          this.syncCredentialRequests();
        } catch (error) {
          this.logError('credential reminder reconcile failed', error);
        }
      }
    } finally {
      this.rechecking = false;
    }
  }

  // -------------------------------------------------------------------------
  // WebSocket send helpers
  // -------------------------------------------------------------------------

  private bufferedBytes(conn: ClientConnection): number {
    try {
      const value = conn.ws.bufferedAmount;
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  /** Hand one already-serialized frame to ws; returns false when the send failed. */
  private sendRaw(conn: ClientConnection, text: string): boolean {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) return false;
    try {
      conn.ws.send(text);
      return true;
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: ws send failed', { error: errorName(error) });
      return false;
    }
  }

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
  private sendControl(conn: ClientConnection, frame: unknown, priority: 'droppable' | 'important' | 'error' | 'pong' = 'droppable'): void {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) return;
    let text: string;
    try {
      text = JSON.stringify(frame);
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: frame serialization failed', { error: errorName(error) });
      return;
    }
    const pong = priority === 'pong' && isRecord(frame) ? frame : undefined;
    this.sendControlText(conn, text, priority, pong);
  }

  private sendControlText(
    conn: ClientConnection,
    text: string,
    priority: 'droppable' | 'important' | 'error' | 'pong',
    pongFrame?: Record<string, unknown>,
  ): void {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) return;
    const buffered = this.bufferedBytes(conn);
    if (buffered + text.length > this.maxOutboundBytesPerConnection) {
      this.droppedControlFrames += 1;
      this.closeSlowConsumer(conn);
      return;
    }
    if (buffered > this.controlBackpressureBytes) {
      if (priority === 'pong') {
        // Coalesce: only the newest ping timestamp is answered once drained.
        const t = pongFrame?.t;
        conn.pendingPong = typeof t === 'number' && Number.isFinite(t) ? { t } : {};
        this.scheduleFlushRetry(conn);
        return;
      }
      if (priority !== 'important') {
        this.droppedControlFrames += 1;
        return;
      }
    }
    this.sendRaw(conn, text);
  }

  /** Send the coalesced pong once the socket is back below the control high-water mark. */
  private flushPendingPong(conn: ClientConnection): void {
    if (conn.closed || conn.pendingPong === null || conn.ws.readyState !== WS_OPEN) return;
    if (this.bufferedBytes(conn) > this.controlBackpressureBytes) {
      this.scheduleFlushRetry(conn);
      return;
    }
    const pending = conn.pendingPong;
    conn.pendingPong = null;
    const frame = pending.t === undefined ? { type: 'pong' } : { type: 'pong', t: pending.t };
    this.sendRaw(conn, JSON.stringify(frame));
  }

  private sendWsError(conn: ClientConnection, code: string, message: string): void {
    this.sendControl(conn, { type: 'error', code, message }, 'error');
  }

  /** Frame types that must not be shed by the soft control high-water mark. */
  private static controlPriorityOf(frame: unknown): 'droppable' | 'important' {
    if (!isRecord(frame)) return 'droppable';
    switch (frame.type) {
      case 'interaction':
      case 'interactionResolved':
      case 'credential-request':
      case 'credentialRequestResolved':
      case 'transcript':
      case 'state':
        return 'important';
      default:
        return 'droppable';
    }
  }

  private broadcast(frame: unknown, except?: ClientConnection): void {
    if (this.conns.size === 0) return;
    let text: string;
    try {
      text = JSON.stringify(frame);
    } catch (error) {
      this.logError('frame serialization failed', error);
      return;
    }
    const priority = RemoteGateway.controlPriorityOf(frame);
    for (const conn of [...this.conns]) {
      if (conn === except) continue;
      this.sendControlText(conn, text, priority);
    }
  }

  /** Restore the reconnect snapshot: current state, then one `interaction` frame per pending request. */
  private sendSnapshot(conn: ClientConnection): void {
    if (conn.closed) return;
    // M3: reconcile with the live host reminder list before replaying, so the
    // snapshot never resurrects reminders cleared while no client was watching
    // (and other connected clients still receive the resolved diffs).
    try {
      this.syncCredentialRequests(conn);
    } catch (error) {
      this.logError('snapshot credential reconcile failed', error);
    }
    try {
      const status = this.readHostCallStatus();
      this.sendControl(conn, this.stateFrame(status.state, status.info, conn), 'important');
    } catch (error) {
      this.logError('snapshot getCallState failed', error);
    }
    // Restore recent captions: replay the newest finalized transcript lines as ordinary
    // `transcript` frames (identical shape to a live push, `important` priority so the soft
    // control high-water mark cannot shed them). This covers lines dropped under congestion
    // on the old socket, lines emitted while the client was offline, and a phone joining a
    // call that is already running. Clients dedupe by role+text+at: lines they already hold
    // in memory for this call stay single.
    for (const line of [...this.recentTranscripts]) {
      this.sendControl(conn, this.transcriptWireFrame(line), 'important');
    }
    let pending: unknown;
    try {
      pending = this.host.pendingInteractions();
    } catch (error) {
      this.logError('snapshot pendingInteractions failed', error);
      pending = [];
    }
    if (Array.isArray(pending)) {
      for (const req of pending) {
        if (req !== null && typeof req === 'object') this.sendControl(conn, { type: 'interaction', req }, 'important');
      }
    }
    // Pending "please enter credential" reminders are replayed so a phone that
    // reconnects (or connects after the reminder was raised) still sees them.
    for (const known of this.knownCredentialRequests.values()) {
      this.sendControl(conn, { type: 'credential-request', request: known.notice }, 'important');
    }
  }

  /**
   * Snapshot of sanitized pending credential reminders reported by the host.
   * Returns null (NOT an empty array) when the host read fails or returns a
   * non-array: the caller must skip this reconcile round instead of treating
   * the failure as "every reminder was cleared" (L1).
   */
  private readPendingCredentialRequests(): CredentialRequestNotice[] | null {
    const host = this.host;
    if (typeof host.pendingCredentialRequests !== 'function') return null;
    try {
      const value = host.pendingCredentialRequests();
      if (!Array.isArray(value)) {
        this.logError('pendingCredentialRequests returned a non-array', new TypeError('pendingCredentialRequests'));
        return null;
      }
      const out: CredentialRequestNotice[] = [];
      for (const entry of value) {
        const clean = sanitizeCredentialNotice(entry);
        if (clean !== null) out.push(clean);
      }
      return out;
    } catch (error) {
      this.logError('pendingCredentialRequests failed', error);
      return null;
    }
  }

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
  private syncCredentialRequests(except?: ClientConnection): void {
    if (typeof this.host.pendingCredentialRequests !== 'function') return;
    const pending = this.readPendingCredentialRequests();
    if (pending === null) return;
    // De-duplicate: last occurrence per requestId wins, then one reminder per
    // ref (the most recently requested one). Dropped duplicates fall out of
    // the diff below and are announced as resolved if previously known.
    const byRequestId = new Map<string, CredentialRequestNotice>();
    for (const notice of pending) byRequestId.set(notice.requestId, notice);
    const byRef = new Map<string, CredentialRequestNotice>();
    for (const notice of byRequestId.values()) {
      const previous = byRef.get(notice.ref);
      if (previous === undefined || notice.lastRequestedAt >= previous.lastRequestedAt) byRef.set(notice.ref, notice);
    }
    let selected = [...byRef.values()];
    if (selected.length > MAX_KNOWN_CREDENTIAL_REQUESTS) {
      selected = selected
        .sort((left, right) => (right.lastRequestedAt - left.lastRequestedAt) || left.requestId.localeCompare(right.requestId))
        .slice(0, MAX_KNOWN_CREDENTIAL_REQUESTS);
    }
    const next = new Map<string, CredentialRequestNotice>();
    for (const notice of selected) next.set(notice.requestId, notice);

    for (const [requestId, previous] of [...this.knownCredentialRequests]) {
      if (next.has(requestId)) continue;
      this.knownCredentialRequests.delete(requestId);
      this.broadcast({ type: 'credentialRequestResolved', requestId, ref: previous.ref }, except);
    }
    for (const [requestId, notice] of next) {
      const fingerprint = JSON.stringify(notice);
      const previous = this.knownCredentialRequests.get(requestId);
      if (previous !== undefined && previous.fingerprint === fingerprint) continue;
      this.knownCredentialRequests.set(requestId, { ref: notice.ref, fingerprint, notice });
      this.broadcast({ type: 'credential-request', request: notice }, except);
    }
  }

  private broadcastInteractionResolved(requestId: string): void {
    if (this.resolvedSeen.has(requestId)) return;
    this.resolvedSeen.add(requestId);
    if (this.resolvedSeen.size > RESOLVED_MEMORY) {
      const oldest = this.resolvedSeen.values().next().value;
      if (typeof oldest === 'string') this.resolvedSeen.delete(oldest);
    }
    this.broadcast({ type: 'interactionResolved', requestId });
  }

  private handleHostTranscript(line: TranscriptLine): void {
    if (line === null || typeof line !== 'object') return;
    if (typeof line.role !== 'string' || typeof line.text !== 'string') return;
    const at = typeof line.at === 'number' && Number.isFinite(line.at) ? line.at : Date.now();
    // P1 live captions: the Host marks output.transcript.updated drafts with
    // `final:false` + `runId` (internal listener metadata, never put on the
    // wire). Finalized lines have no such marker (or `final:true`).
    const meta = line as TranscriptLine & { readonly final?: boolean; readonly runId?: string; readonly callId?: string };
    const isFinal = meta.final !== false;
    const draftRunId = typeof meta.runId === 'string' && meta.runId.length > 0 ? meta.runId : undefined;
    // Internal callId (never on the wire): a different call's line proves the
    // buffered captions are stale even if the state notification was missed.
    const callId = typeof meta.callId === 'string' && meta.callId.length > 0 ? meta.callId : undefined;
    if (callId !== undefined && callId !== this.recentTranscriptsCallId) {
      this.recentTranscripts.length = 0;
      this.recentTranscriptMeta.length = 0;
      this.recentTranscriptsCallId = callId;
    }
    const turn = typeof line.turn === 'string' && line.turn.trim().length > 0 && line.turn.length <= 64
      ? line.turn
      : undefined;
    const revision = typeof line.revision === 'number' && Number.isSafeInteger(line.revision) && line.revision >= 0
      ? line.revision
      : undefined;
    // Remember the line for reconnect replay (bounded, newest last) with the exact `at` that
    // is broadcast live, so clients can recognise a replayed line as the one they already have.
    if (line.text.length > 0) {
      if (turn !== undefined) {
        // Turn-keyed user captions: `updated` drafts, the confirmed `done` and
        // any later `revised` text are versions of the SAME (role, turn) line.
        // Replace the entry in place, regardless of runId/at, so revisions and
        // stale cross-turn draft prefixes never stack as extra dialogue rows.
        let turnIndex = -1;
        for (let index = this.recentTranscripts.length - 1; index >= 0; index -= 1) {
          const candidate = this.recentTranscripts[index];
          if (candidate !== undefined && candidate.role === line.role && candidate.turn === turn) {
            turnIndex = index;
            break;
          }
        }
        const entry: TranscriptLine = {
          role: line.role,
          text: line.text,
          at,
          turn,
          ...(revision !== undefined ? { revision } : {}),
        };
        if (turnIndex >= 0) {
          this.recentTranscripts[turnIndex] = entry;
          this.recentTranscriptMeta[turnIndex] = { draft: !isFinal, ...(draftRunId !== undefined ? { runId: draftRunId } : {}) };
        } else {
          this.recentTranscripts.push(entry);
          this.recentTranscriptMeta.push({ draft: !isFinal, ...(draftRunId !== undefined ? { runId: draftRunId } : {}) });
          while (this.recentTranscripts.length > MAX_REPLAYED_TRANSCRIPTS) {
            this.recentTranscripts.shift();
            this.recentTranscriptMeta.shift();
          }
        }
      } else {
        const lastIndex = this.recentTranscripts.length - 1;
        const last = lastIndex >= 0 ? this.recentTranscripts[lastIndex] : undefined;
        const lastMeta = lastIndex >= 0 ? this.recentTranscriptMeta[lastIndex] : undefined;
        // A newer version (draft or finalized) of the same reply carries the
        // same runId + stable `at`: replace the previous version in the replay
        // buffer instead of stacking partial captions.
        const replacesDraft = last !== undefined && lastMeta !== undefined
          && last.role === line.role && last.at === at
          && draftRunId !== undefined && lastMeta.runId === draftRunId;
        // Anonymous live draft (no run id) with the same role + at also replaces
        // the previous anonymous draft of the same tick.
        const replacesAnonymousDraft = !isFinal && last !== undefined && lastMeta !== undefined
          && last.role === line.role && last.at === at && draftRunId === undefined && lastMeta.runId === undefined
          && (lastMeta.draft || meta.runId === undefined);
        if (replacesDraft || replacesAnonymousDraft) {
          this.recentTranscripts[lastIndex] = { role: line.role, text: line.text, at };
          this.recentTranscriptMeta[lastIndex] = { draft: !isFinal, ...(draftRunId !== undefined ? { runId: draftRunId } : {}) };
        } else {
          this.recentTranscripts.push({ role: line.role, text: line.text, at });
          this.recentTranscriptMeta.push({ draft: !isFinal, ...(draftRunId !== undefined ? { runId: draftRunId } : {}) });
          while (this.recentTranscripts.length > MAX_REPLAYED_TRANSCRIPTS) {
            this.recentTranscripts.shift();
            this.recentTranscriptMeta.shift();
          }
        }
      }
    }
    this.broadcast(this.transcriptWireFrame({ role: line.role, text: line.text, at, ...(turn !== undefined ? { turn } : {}) }));
  }

  /**
   * Wire shape of a transcript frame: `{type, role, text, at}` plus the
   * optional `turn` for turn-keyed user captions. Lines without a turn keep
   * the exact historical shape (no extra fields); revision/final/runId stay
   * internal to Host/gateway state.
   */
  private transcriptWireFrame(line: TranscriptLine): Record<string, unknown> {
    const frame: Record<string, unknown> = { type: 'transcript', role: line.role, text: line.text, at: line.at };
    if (typeof line.turn === 'string' && line.turn.trim().length > 0 && line.turn.length <= 64) frame.turn = line.turn;
    return frame;
  }

  // -------------------------------------------------------------------------
  // Downstream audio + backpressure
  // -------------------------------------------------------------------------

  private broadcastAudio(chunk: AudioOutChunk): void {
    if (chunk === null || typeof chunk !== 'object') return;
    const raw: unknown = chunk.data;
    let pcm: Buffer;
    if (Buffer.isBuffer(raw)) pcm = raw;
    else if (raw instanceof Uint8Array) pcm = Buffer.from(raw);
    else return;
    if (pcm.length === 0) return;
    const sampleRate = typeof chunk.sampleRate === 'number' && Number.isFinite(chunk.sampleRate) && chunk.sampleRate > 0
      ? chunk.sampleRate
      : 24000;
    const chunkId = typeof chunk.chunkId === 'string' ? chunk.chunkId : '';
    const runId = typeof chunk.runId === 'string' ? chunk.runId : '';
    const turnId = typeof chunk.turnId === 'string' ? chunk.turnId : '';
    const last = chunk.last === true;
    // H-1: `scopeEnd` is an optional non-terminal flag on the last chunk of an
    // audio scope closed by `response.audio.done`. Read structurally so older
    // hosts/fakes without the field keep the exact historical frame shape
    // (the field is emitted ONLY when true; never together with last:true).
    const scopeEnd = (chunk as AudioOutChunk & { readonly scopeEnd?: boolean }).scopeEnd === true && !last;
    let audioFrame: string;
    try {
      audioFrame = JSON.stringify({
        type: 'audio',
        data: pcm.toString('base64'),
        sampleRate,
        chunkId,
        runId,
        turnId,
        last,
        ...(scopeEnd ? { scopeEnd: true } : {}),
      });
    } catch (error) {
      this.logError('audio frame serialization failed', error);
      return;
    }
    // audioEnd is enqueued right behind the final audio chunk so both keep
    // their relative order. H-1 two-signal model:
    //  - `scopeEnd:true` (always with last:false) is forwarded on the last
    //    audio frame of a scope closed by `response.audio.done`. It tells the
    //    client "all audio of this scope was delivered" so a fully-played run
    //    can send `playedRun` → MOSS `playback.completed` (MOSS withholds the
    //    assistant transcript until then). It emits NO audioEnd.
    //  - `last:true` only marks a TRUE run terminal (response.ended / stop /
    //    interrupt / hang-up / teardown) and is followed by `audioEnd`. When
    //    the carrier was already flushed with scopeEnd, the manager sends the
    //    audioEnd through `onRunAudioEnd` → broadcastAudioEnd instead.
    // audioEnd entries are coalesced per run and bounded together with the
    // audio queue (L9); audio frames are shed first. M-4: the audioEnd frame is
    // materialized at send time with this connection's `dropped` count for the
    // run (omitted when zero), so clients can suppress a false `playedRun` for
    // incomplete audio.
    const baseEndFrame = last ? JSON.stringify({ type: 'audioEnd', runId }) : null;
    const audioBytes = audioFrame.length;
    const endBytes = baseEndFrame === null ? 0 : baseEndFrame.length;
    for (const conn of [...this.conns]) {
      // M-4 extension for the non-terminal scope end: if THIS connection lost
      // audio chunks of the run, the scope-closing frame carries
      // `dropped: <count>` at send time (see scopeEndRunId) so the client can
      // taint the run and never report a false playedRun for incomplete audio
      // — the true-terminal audioEnd may arrive later (or never, on timeout).
      // The per-run counter is kept until the audioEnd consumes it.
      this.enqueueAudio(conn, {
        kind: 'audio',
        frame: audioFrame,
        bytes: audioBytes,
        runId,
        ...(scopeEnd ? { scopeEndRunId: runId } : {}),
      });
      if (baseEndFrame !== null) this.enqueueAudio(conn, { kind: 'audioEnd', frame: baseEndFrame, bytes: endBytes, runId });
    }
  }

  /**
   * H-1: broadcast a standalone `audioEnd{runId}` announced by the Host
   * (`onRunAudioEnd`) for a run whose final carrier chunk was already flushed
   * with `scopeEnd:true` at `response.audio.done`. Ordered after every audio
   * frame already queued (the queue is FIFO), coalesced per run while queued,
   * and M-4 `dropped` accounting is applied at send time exactly like the
   * carrier-following audioEnd.
   */
  private broadcastAudioEnd(runId: string): void {
    if (typeof runId !== 'string' || runId.length === 0) return;
    const frame = JSON.stringify({ type: 'audioEnd', runId });
    const bytes = frame.length;
    for (const conn of [...this.conns]) {
      this.enqueueAudio(conn, { kind: 'audioEnd', frame, bytes, runId });
    }
  }

  private enqueueAudio(conn: ClientConnection, entry: PendingAudioEntry): void {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) return;
    if (entry.kind === 'audioEnd') {
      // Coalesce repeated audioEnd frames for the same run while queued.
      if (conn.pending.some((queued) => queued.kind === 'audioEnd' && queued.runId === entry.runId)) return;
    }
    conn.pending.push(entry);
    this.enforceQueueBounds(conn);
    this.shedAndFlush(conn);
  }

  /**
   * M-4: account for one dropped pending entry. Dropping an audio chunk also
   * taints its run for THIS connection: the next audioEnd sent to it carries
   * `dropped: <count>` so the client will not report a whole-run `playedRun`.
   */
  private recordAudioDrop(conn: ClientConnection, entry: { readonly kind: 'audio' | 'audioEnd'; readonly runId?: string }): void {
    if (entry.kind === 'audioEnd') {
      this.droppedAudioEndFrames++;
      return;
    }
    this.droppedAudioChunks++;
    const runId = entry.runId;
    if (typeof runId !== 'string' || runId.length === 0) return;
    const next = (conn.droppedAudioByRun.get(runId) ?? 0) + 1;
    conn.droppedAudioByRun.delete(runId);
    conn.droppedAudioByRun.set(runId, next);
    while (conn.droppedAudioByRun.size > 256) {
      const oldest = conn.droppedAudioByRun.keys().next().value;
      if (typeof oldest !== 'string') break;
      conn.droppedAudioByRun.delete(oldest);
    }
  }

  /** M-4: the audioEnd frame for a connection, with `dropped` when chunks of the run were shed. */
  private audioEndFrameFor(conn: ClientConnection, runId: string | undefined, fallback: string): string {
    if (typeof runId !== 'string' || runId.length === 0) return fallback;
    const dropped = conn.droppedAudioByRun.get(runId) ?? 0;
    if (dropped <= 0) return fallback;
    conn.droppedAudioByRun.delete(runId);
    return JSON.stringify({ type: 'audioEnd', runId, dropped });
  }

  /**
   * Bounded queue (L9): at most `maxQueuedAudioChunks` audio frames,
   * `maxQueuedAudioEndFrames` audioEnd frames and `maxQueuedAudioBytes` bytes
   * per connection. Audio frames are dropped oldest-first; audioEnd frames are
   * only dropped when there is no audio frame left to shed.
   */
  private enforceQueueBounds(conn: ClientConnection): void {
    let queuedAudioEnd = 0;
    let totalBytes = 0;
    for (const entry of conn.pending) {
      totalBytes += entry.bytes;
      if (entry.kind === 'audioEnd') queuedAudioEnd++;
    }
    while (queuedAudioEnd > this.maxQueuedAudioEndFrames) {
      const index = conn.pending.findIndex((entry) => entry.kind === 'audioEnd');
      if (index < 0) break;
      const removed = conn.pending.splice(index, 1)[0];
      totalBytes -= removed?.bytes ?? 0;
      queuedAudioEnd--;
      if (removed !== undefined) this.recordAudioDrop(conn, removed);
    }
    while (totalBytes > this.maxQueuedAudioBytes && conn.pending.length > 0) {
      let index = conn.pending.findIndex((entry) => entry.kind === 'audio');
      if (index < 0) index = conn.pending.findIndex((entry) => entry.kind === 'audioEnd');
      if (index < 0) break;
      const removed = conn.pending.splice(index, 1)[0];
      if (removed === undefined) break;
      totalBytes -= removed.bytes;
      this.recordAudioDrop(conn, removed);
    }
  }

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
  private shedAndFlush(conn: ClientConnection): void {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) {
      conn.pending.length = 0;
      this.clearFlushTimer(conn);
      return;
    }
    if (this.bufferedBytes(conn) > this.maxOutboundBytesPerConnection) {
      conn.pending.length = 0;
      this.closeSlowConsumer(conn);
      return;
    }
    let queuedAudio = 0;
    for (const entry of conn.pending) {
      if (entry.kind === 'audio') queuedAudio++;
    }
    while (queuedAudio > this.maxQueuedAudioChunks) {
      const index = conn.pending.findIndex((entry) => entry.kind === 'audio');
      if (index < 0) break;
      const removed = conn.pending.splice(index, 1)[0];
      queuedAudio--;
      if (removed !== undefined) this.recordAudioDrop(conn, removed);
    }
    while (
      conn.pending.length > 0
      && conn.ws.readyState === WS_OPEN
      && conn.ws.bufferedAmount <= this.audioBackpressureBytes
    ) {
      const entry = conn.pending.shift() as PendingAudioEntry;
      if (entry.kind === 'audio') {
        try {
          let frameToSend = entry.frame;
          if (entry.scopeEndRunId !== undefined && entry.scopeEndRunId.length > 0) {
            const dropped = conn.droppedAudioByRun.get(entry.scopeEndRunId) ?? 0;
            if (dropped > 0) {
              // Append the per-connection dropped count to the scope-closing
              // audio frame (plain `{...,"dropped":N}` injection; the frame is
              // a JSON object produced by JSON.stringify above).
              frameToSend = entry.frame.replace(/\}$/, `,"dropped":${dropped}}`);
            }
          }
          conn.ws.send(frameToSend, (err?: Error | null) => {
            if (err) return;
            this.sentAudioChunks++;
            try {
              this.shedAndFlush(conn);
              this.flushPendingPong(conn);
            } catch (error) {
              this.logError('audio flush failed', error);
            }
          });
        } catch (error) {
          this.logger?.debug?.('dsh-moss-concertante gateway: audio send failed', { error: errorName(error) });
        }
      } else {
        this.sendRaw(conn, this.audioEndFrameFor(conn, entry.runId, entry.frame));
      }
    }
    if (conn.pending.length > 0) this.scheduleFlushRetry(conn);
    else this.clearFlushTimer(conn);
  }

  private scheduleFlushRetry(conn: ClientConnection): void {
    if (conn.flushTimer !== null || conn.closed) return;
    const timer = setTimeout(() => {
      conn.flushTimer = null;
      try {
        this.shedAndFlush(conn);
        this.flushPendingPong(conn);
      } catch (error) {
        this.logError('audio flush retry failed', error);
      }
      if (!conn.closed && (conn.pending.length > 0 || conn.pendingPong !== null)) this.scheduleFlushRetry(conn);
    }, BACKPRESSURE_RETRY_MS);
    timer.unref?.();
    conn.flushTimer = timer;
  }

  private clearFlushTimer(conn: ClientConnection): void {
    if (conn.flushTimer !== null) {
      clearTimeout(conn.flushTimer);
      conn.flushTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound WebSocket frames
  // -------------------------------------------------------------------------

  private async handleWsMessage(conn: ClientConnection, data: unknown, isBinary: boolean): Promise<void> {
    if (conn.closed || this.disposed) {
      // Inbound frame arrived after this connection was closed (or after gateway dispose).
      this.countUplinkRejected(conn, 'closedOrDisposed');
      this.scheduleHostUplinkDiagnostics();
      return;
    }
    // Any authenticated inbound frame proves the token socket is alive
    // (audio at ~50 Hz, client ping every 10 s, mute/receipts/diagnostics).
    conn.lastInboundAt = Date.now();
    // M2: re-run the same-token stale check on inbound frames of the newer
    // socket, so an older half-open sibling is probed/retired as soon as real
    // traffic arrives instead of waiting for the next periodic sweep.
    if (conn.authKind === 'token') this.recheckStaleTokenSiblings(conn, conn.lastInboundAt);
    // Only token-authenticated connections are tied to a revocable store
    // record. Ticket connections were authorized once at the loopback
    // handshake and are not re-verified against the token store.
    if (conn.authKind === 'token') {
    // Revocation check on inbound traffic, throttled per connection so an
    // audio stream does not re-read the token store 50 times per second.
    const now = Date.now();
    // Cheap revocation-epoch check on every frame: when the store bumped its
    // epoch (some token was revoked) force a full verify immediately; when the
    // epoch is unchanged only the low-frequency interval check runs, so audio
    // frames do not pay a sha256/verifyToken each time.
    const epoch = this.currentRevocationEpoch();
    let mustVerify = now - conn.lastInboundTokenCheckAt >= this.inboundTokenCheckIntervalMs;
    if (epoch !== null && conn.lastSeenEpoch !== epoch) mustVerify = true;
    if (mustVerify) {
      conn.lastInboundTokenCheckAt = now;
      const result = await this.verifyTokenForRequest(conn.token);
      if (conn.closed) {
        this.countUplinkRejected(conn, 'closedOrDisposed');
        this.scheduleHostUplinkDiagnostics();
        return;
      }
      if (result === 'invalid') {
        this.countUplinkRejected(conn, 'tokenCheckError');
        this.scheduleHostUplinkDiagnostics();
        if (epoch !== null) conn.lastSeenEpoch = epoch;
        this.closeUnauthorized(conn);
        return;
      }
      // Fail closed while the token store is unavailable: do not act on the
      // frame, keep lastSeenEpoch behind so the next frame retries the check.
      if (result === 'error') {
        this.countUplinkRejected(conn, 'tokenCheckError');
        this.scheduleHostUplinkDiagnostics();
        return;
      }
      // L10: advance the observed epoch only after the verification actually
      // succeeded. A transient token-store error leaves lastSeenEpoch behind,
      // so the next inbound frame retries immediately instead of waiting for
      // the periodic interval.
      if (epoch !== null && result === 'valid') conn.lastSeenEpoch = epoch;
    }
    }
    if (isBinary) {
      this.sendWsError(conn, 'bad-frame', '仅支持 JSON 文本帧');
      return;
    }
    let text: string | null;
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    else text = null;
    if (text === null) {
      this.sendWsError(conn, 'bad-frame', '无法读取帧数据');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendWsError(conn, 'bad-json', '帧不是合法 JSON');
      return;
    }
    if (!isRecord(parsed)) {
      this.sendWsError(conn, 'bad-frame', '每帧必须是 JSON 对象');
      return;
    }
    const type = parsed.type;
    if (typeof type !== 'string') {
      this.sendWsError(conn, 'bad-frame', '帧缺少字符串 type');
      return;
    }
    switch (type) {
      case 'audio':
        this.handleAudioFrame(conn, parsed);
        return;
      case 'played':
        this.handlePlayedFrame(conn, parsed);
        return;
      case 'playedRun':
        this.handlePlayedRunFrame(conn, parsed);
        return;
      case 'interrupt':
        this.handleInterruptFrame(conn, parsed);
        return;
      case 'mute':
        this.handleMuteFrame(conn, parsed);
        return;
      case 'ping':
        this.handlePingFrame(conn, parsed);
        return;
      case 'client-diagnostics':
        // H7: Android capture/uplink counters. Invalid frames are ignored
        // silently (never reply bad-frame: an old gateway error pops UI warnings).
        this.handleClientDiagnosticsFrame(parsed);
        return;
      default:
        this.sendWsError(conn, 'bad-frame', `未知帧类型: ${type.slice(0, 40)}`);
    }
  }

  private handleAudioFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    if (conn.uplink === undefined) {
      (conn as unknown as { uplink: GatewayUplinkCounters }).uplink = emptyUplinkCounters();
    }
    // `received` counts every inbound audio frame, including ones rejected
    // below. `accepted`/`bytes` only advance after gateway validation succeeds.
    conn.uplink.received += 1;
    this.uplinkTotals.received += 1;
    try {
    const seq = frame.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      this.countUplinkRejected(conn, 'seqNonInt');
      this.sendWsError(conn, 'bad-frame', 'audio.seq 必须是非负安全整数');
      return;
    }
    if (conn.lastSeq !== null && seq <= conn.lastSeq) {
      this.countUplinkRejected(conn, 'seqNotIncreasing');
      this.sendWsError(
        conn,
        'audio-seq',
        `audio.seq 必须严格递增（已接受的最大 seq=${conn.lastSeq}，收到 ${seq}）；该帧已丢弃`,
      );
      return;
    }
    const data = frame.data;
    if (typeof data !== 'string') {
      this.countUplinkRejected(conn, 'badBase64');
      this.sendWsError(conn, 'audio-invalid', 'audio.data 必须是 canonical base64 字符串');
      return;
    }
    if (data.length === 0) {
      this.countUplinkRejected(conn, 'empty');
      this.sendWsError(conn, 'audio-invalid', '音频块必须是非空、字节数为偶数的 PCM16，且 ≤1024 字节');
      return;
    }
    const pcm = decodeCanonicalBase64(data);
    if (pcm === null) {
      this.countUplinkRejected(conn, data.length > MAX_AUDIO_BASE64_CHARS ? 'oversized' : 'badBase64');
      this.sendWsError(conn, 'audio-invalid', 'audio.data 必须是 canonical base64（解码后 ≤1024 字节）');
      return;
    }
    if (pcm.length === 0) {
      this.countUplinkRejected(conn, 'empty');
      this.sendWsError(conn, 'audio-invalid', '音频块必须是非空、字节数为偶数的 PCM16，且 ≤1024 字节');
      return;
    }
    if (pcm.length > MAX_AUDIO_FRAME_BYTES) {
      this.countUplinkRejected(conn, 'oversized');
      this.sendWsError(conn, 'audio-invalid', '音频块必须是非空、字节数为偶数的 PCM16，且 ≤1024 字节');
      return;
    }
    if (pcm.length % 2 !== 0) {
      this.countUplinkRejected(conn, 'invalidLength');
      this.sendWsError(conn, 'audio-invalid', '音频块必须是非空、字节数为偶数的 PCM16，且 ≤1024 字节');
      return;
    }
    // Accepted transport frame: only now does the seq high-water mark advance.
    const previousSeq = conn.lastSeq;
    if (previousSeq !== null && seq > previousSeq + 1) {
      // A jump means the client skipped sequence numbers: those frames never
      // arrived at the gateway (lost in transit / never sent) and their audio
      // is permanently absent from MOSS's input. Gaps stay legal (the frame is
      // accepted) but are now counted as incident evidence.
      const gap = seq - previousSeq - 1;
      const at = Date.now();
      conn.uplink.gaps.gapsCount += 1;
      conn.uplink.gaps.missingFrames += gap;
      conn.uplink.gaps.maxGap = Math.max(conn.uplink.gaps.maxGap, gap);
      conn.uplink.gaps.lastGapAt = at;
      this.uplinkTotals.gaps.gapsCount += 1;
      this.uplinkTotals.gaps.missingFrames += gap;
      this.uplinkTotals.gaps.maxGap = Math.max(this.uplinkTotals.gaps.maxGap, gap);
      this.uplinkTotals.gaps.lastGapAt = at;
      this.logger?.warn?.('dsh-moss-concertante gateway: uplink seq gap detected', {
        connectionId: conn.connId,
        prevSeq: previousSeq,
        seq,
        missingFrames: gap,
        missingAudioMs: gap * MAX_AUDIO_FRAME_MS,
      });
    }
    conn.lastSeq = seq;
    conn.uplink.accepted += 1;
    this.uplinkTotals.accepted += 1;
    conn.uplink.bytes += pcm.length;
    this.uplinkTotals.bytes += pcm.length;
    const now = Date.now();
    if (this.isConnectionEffectivelyMuted(conn)) {
      // H4 effective mute = global mute layer OR this connection's explicit
      // mute. Drop only this frame; other unmuted connections keep flowing.
      conn.uplink.droppedByMute += 1;
      this.uplinkTotals.droppedByMute += 1;
      return;
    }
    // Adaptive per-frame voice analysis feeds diagnostics + H2 confirmation.
    const analysis = this.analyzeVoiceFrame(conn, pcm, now);
    const durationMs = (pcm.length / 2 / 16_000) * 1000;
    this.noteUplinkVoiceActivity(conn, analysis.hasVoice, analysis.rms, durationMs, now);
    const unmutedCount = this.countOpenUnmutedConnections();
    if (unmutedCount <= 1) {
      // H1: exactly one unmuted connection is the only possible source. Select
      // it unconditionally and forward EVERY frame (digital silence included,
      // because it is what MOSS VAD needs to detect speech end).
      if (this.selectedConn !== conn) {
        this.setSelectedConnection(conn, now, true, {
          reason: 'single-auto',
          subject: conn,
          incumbent: this.selectedConn,
        });
      } else if (this.steadyHeldConn !== null) {
        // Defensive: with one unmuted connection H1 always reports it as the
        // source; clear a stale held-filler role.
        this.steadyHeldConn = null;
        this.pushArbitrationEvent('single-auto', null, conn.connId, conn, conn, now);
        this.broadcastCurrentHostState();
      }
      this.forwardUplinkFrame(conn, pcm);
    } else if (this.selectedConn === conn) {
      // Incumbent. H2: its own voice frames keep flowing while a challenger is
      // merely confirming. N1: its non-voice (silence/noise) frames are
      // withheld ONLY while another connection has live voice evidence, so
      // MOSS does not first receive a stale zero run / already-past noise from
      // the previous source right before the handover pre-roll (the challenger's
      // real pre-roll covers exactly that audio interval). With no active
      // challenger voice, every incumbent frame keeps flowing—INCLUDING a
      // steadySignal one—so MOSS receives a continuous stream and can endpoint
      // an open turn normally. Never release a selected connection merely
      // because its signal became steady.
      //
      // N1 exemption for a steadySignal incumbent: a sparse challenger keeps
      // refreshing hasActiveVoiceChallenger for the whole 500-600 ms
      // confirmation window (20 ms voice every 100-120 ms), while its real
      // pre-roll only covers 120 ms of audio. Withholding the incumbent's
      // non-voice frames for that whole window therefore left the Host with a
      // 400-600 ms frame hole (and 5 unconfirmed frames withheld it for as
      // long as the evidence kept refreshing). A steady incumbent's own frames
      // are noise, so withholding them buys nothing: keep forwarding them until
      // a confirmed challenger actually takes over in setSelectedConnection.
      // Non-steady incumbents keep the N1 rule unchanged.
      if (!analysis.hasVoice && conn.steadySignal !== true && this.hasActiveVoiceChallenger(conn, now)) {
        conn.uplink.droppedByArbitration += 1;
        this.uplinkTotals.droppedByArbitration += 1;
      } else {
        this.forwardUplinkFrame(conn, pcm);
      }
      this.refreshArbitration(now);
    } else {
      // Multi-connection arbitration: hold real audio in the bounded pre-roll
      // (never synthesized silence) while the connection is not the source.
      // The frame is tentatively counted as an arbitration drop; if this or a
      // later confirmation selects the connection, flushConnectionPreroll moves
      // the whole pre-roll to forwardedToHost exactly once, in order.
      this.bufferUplinkPreroll(conn, pcm, now, analysis.hasVoice);
      conn.uplink.droppedByArbitration += 1;
      this.uplinkTotals.droppedByArbitration += 1;
      this.refreshArbitration(now);
    }
    } finally {
      this.scheduleHostUplinkDiagnostics();
    }
  }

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
  private handleClientDiagnosticsFrame(frame: Record<string, unknown>): void {
    if (frame.schema !== CLIENT_DIAGNOSTICS_SCHEMA || frame.v !== 1) return;
    if (typeof frame.final !== 'boolean') return;
    if (typeof frame.at !== 'number' || !Number.isSafeInteger(frame.at) || frame.at < 0) return;
    if (typeof frame.uptimeMs !== 'number' || !Number.isSafeInteger(frame.uptimeMs) || frame.uptimeMs < 0) return;
    const uplinkRaw = frame.uplink;
    const captureRaw = frame.capture;
    if (!isRecord(uplinkRaw) || !isRecord(captureRaw)) return;
    const uplinkGroup = sanitizeClientCounterGroup(uplinkRaw, CLIENT_DIAGNOSTICS_UPLINK_INT_KEYS, CLIENT_DIAGNOSTICS_UPLINK_MINUS_ONE_KEYS);
    const captureGroup = sanitizeClientCounterGroup(
      captureRaw,
      CLIENT_DIAGNOSTICS_CAPTURE_INT_KEYS,
      CLIENT_DIAGNOSTICS_CAPTURE_MINUS_ONE_KEYS,
      CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN_OVERRIDES,
      CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES,
    );
    const capture: Record<string, unknown> = {};
    const droppedFields: string[] = [
      ...uplinkGroup.dropped.map((key) => `uplink.${key}`),
      ...captureGroup.dropped.map((key) => `capture.${key}`),
    ];
    if (typeof captureRaw.phase === 'string' && captureRaw.phase.length <= CLIENT_DIAGNOSTICS_MAX_PHASE_CHARS) {
      capture.phase = captureRaw.phase;
    } else if (Object.hasOwn(captureRaw, 'phase')) {
      droppedFields.push('capture.phase');
    }
    // Optional ASCII capture diagnostics (rebuild summary / mic notice /
    // route failure reason). An invalid value drops only this field, never the
    // whole frame; a missing key stays absent.
    for (const key of CLIENT_DIAGNOSTICS_CAPTURE_ASCII_KEYS) {
      const value = captureRaw[key];
      if (typeof value === 'string'
        && value.length <= CLIENT_DIAGNOSTICS_MAX_REBUILD_REASON_CHARS
        && /^[\x20-\x7E]*$/.test(value)) {
        capture[key] = value;
      } else if (Object.hasOwn(captureRaw, key)) {
        droppedFields.push(`capture.${key}`);
      }
    }
    // Output-route diagnostics: attachBranch is a fixed enum ("" = unknown),
    // not arbitrary ASCII. A missing key stays absent; an invalid value drops
    // only this field and never the frame.
    if (typeof captureRaw.attachBranch === 'string'
      && CLIENT_DIAGNOSTICS_ATTACH_BRANCH_VALUES.has(captureRaw.attachBranch)) {
      capture.attachBranch = captureRaw.attachBranch;
    } else if (Object.hasOwn(captureRaw, 'attachBranch')) {
      droppedFields.push('capture.attachBranch');
    }
    // First-playback gate reason is a fixed enum ("" = no wait happened), so it
    // is validated against that set instead of the generic printable-ASCII
    // contract. Same contract as attachBranch: missing stays absent, invalid
    // drops only this field and never the frame.
    if (typeof captureRaw.playbackGateReason === 'string'
      && CLIENT_DIAGNOSTICS_PLAYBACK_GATE_REASONS.has(captureRaw.playbackGateReason)) {
      capture.playbackGateReason = captureRaw.playbackGateReason;
    } else if (Object.hasOwn(captureRaw, 'playbackGateReason')) {
      droppedFields.push('capture.playbackGateReason');
    }
    if (typeof captureRaw.active === 'boolean') {
      capture.active = captureRaw.active;
    } else if (Object.hasOwn(captureRaw, 'active')) {
      droppedFields.push('capture.active');
    }
    // fix-mute-ux: true while the uplink gate was muted but AudioRecord kept
    // reading (frames then dropped at enqueue). Boolean flag; invalid -> drop field only.
    if (typeof captureRaw.mutedWhileCapturing === 'boolean') {
      capture.mutedWhileCapturing = captureRaw.mutedWhileCapturing;
    } else if (Object.hasOwn(captureRaw, 'mutedWhileCapturing')) {
      droppedFields.push('capture.mutedWhileCapturing');
    }
    for (const [key, value] of Object.entries(captureGroup.values)) capture[key] = value;
    if (Object.hasOwn(captureRaw, 'overrunSuspected')) {
      const suspected = captureRaw.overrunSuspected;
      // Contract: normally a non-negative integer; tolerate the boolean flag
      // form some client builds emit. Anything else only drops this field.
      if (typeof suspected === 'boolean') capture.overrunSuspected = suspected;
      else if (typeof suspected === 'number' && Number.isSafeInteger(suspected) && suspected >= 0) capture.overrunSuspected = suspected;
      else droppedFields.push('capture.overrunSuspected');
    }
    if (droppedFields.length > 0) {
      this.logger?.debug?.('dsh-moss-concertante gateway: client-diagnostics dropped invalid fields', {
        fields: droppedFields.slice(0, 32),
      });
    }
    const hook = this.host.reportClientDiagnostics;
    if (typeof hook !== 'function') return;
    try {
      hook.call(this.host, {
        schema: CLIENT_DIAGNOSTICS_SCHEMA,
        v: 1,
        final: frame.final,
        at: frame.at,
        uptimeMs: frame.uptimeMs,
        uplink: uplinkGroup.values,
        capture,
      });
    } catch (error) {
      this.logger?.debug?.('dsh-moss-concertante gateway: reportClientDiagnostics failed', { error: errorName(error) });
    }
  }

  private emitPlaybackEvent(event: PlaybackEvent): void {
    const hook = this.host.onPlaybackEvent;
    if (typeof hook !== 'function') return;
    try {
      hook.call(this.host, event);
    } catch (error) {
      this.logError('host.onPlaybackEvent failed', error);
    }
  }

  private handlePlayedFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    const runId = frame.runId;
    const turnId = frame.turnId;
    const chunkId = frame.chunkId;
    if (
      typeof runId !== 'string' || runId.length > MAX_RECEIPT_ID_CHARS
      // P2: turnId is optional metadata (older/simple clients omit it, Android
      // sends "" when unknown). Rejecting the whole receipt over it would drop
      // the per-chunk `playback.chunk.completed` MOSS needs. Only a present
      // non-string or an over-long value is a bad frame.
      || (turnId !== undefined && (typeof turnId !== 'string' || turnId.length > MAX_RECEIPT_ID_CHARS))
      || typeof chunkId !== 'string' || chunkId.length === 0 || chunkId.length > MAX_RECEIPT_ID_CHARS
    ) {
      this.sendWsError(conn, 'bad-frame', `played 需要字符串 runId、可选字符串 turnId 和非空 chunkId（各 ≤${MAX_RECEIPT_ID_CHARS} 字符）`);
      return;
    }
    // Empty/absent turnId is forwarded as '' (the manager omits it when
    // building the MOSS frame; the MOSS connection fills it from the audio
    // context when known).
    this.emitPlaybackEvent({ kind: 'played', runId, turnId: typeof turnId === 'string' ? turnId : '', chunkId });
  }

  private handlePlayedRunFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    const runId = frame.runId;
    if (typeof runId !== 'string' || runId.length === 0 || runId.length > MAX_RECEIPT_ID_CHARS) {
      this.sendWsError(conn, 'bad-frame', `playedRun 需要非空字符串 runId（≤${MAX_RECEIPT_ID_CHARS} 字符）`);
      return;
    }
    const turnId = frame.turnId;
    if (turnId !== undefined && (typeof turnId !== 'string' || turnId.length > MAX_RECEIPT_ID_CHARS)) {
      this.sendWsError(conn, 'bad-frame', `playedRun.turnId 必须是字符串（≤${MAX_RECEIPT_ID_CHARS} 字符）`);
      return;
    }
    // turnId is optional; when the client echoes it the manager can forward it
    // to MOSS `playback.completed` alongside the run id.
    this.emitPlaybackEvent({
      kind: 'playedRun',
      runId,
      ...(typeof turnId === 'string' && turnId.length > 0 ? { turnId } : {}),
    });
  }

  private handleInterruptFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    let playedMs = 0;
    const playedRaw = frame.playedMs;
    if (playedRaw !== undefined) {
      if (typeof playedRaw !== 'number' || !Number.isFinite(playedRaw) || playedRaw < 0 || playedRaw > MAX_PLAYED_MS) {
        this.sendWsError(conn, 'bad-frame', `interrupt.playedMs 必须是 0..${MAX_PLAYED_MS} 的有限数字`);
        return;
      }
      playedMs = playedRaw;
    }
    const runId = frame.runId;
    const turnId = frame.turnId;
    if (runId !== undefined && (typeof runId !== 'string' || runId.length > MAX_RECEIPT_ID_CHARS)) {
      this.sendWsError(conn, 'bad-frame', `interrupt.runId 必须是字符串（≤${MAX_RECEIPT_ID_CHARS} 字符）`);
      return;
    }
    if (turnId !== undefined && (typeof turnId !== 'string' || turnId.length > MAX_RECEIPT_ID_CHARS)) {
      this.sendWsError(conn, 'bad-frame', `interrupt.turnId 必须是字符串（≤${MAX_RECEIPT_ID_CHARS} 字符）`);
      return;
    }
    this.emitPlaybackEvent({
      kind: 'interrupted',
      playedMs,
      ...(typeof runId === 'string' ? { runId } : {}),
      ...(typeof turnId === 'string' ? { turnId } : {}),
    });
    try {
      this.host.interrupt();
    } catch (error) {
      this.logError('host.interrupt failed', error);
      this.sendWsError(conn, 'internal', '打断失败');
    }
  }

  private handleMuteFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    if (typeof frame.muted !== 'boolean') {
      this.sendWsError(conn, 'bad-frame', 'mute.muted 必须是布尔值');
      return;
    }
    try {
      // Per-connection mute: this frame only controls the sending connection.
      // The host-wide mute port is reserved for the explicit global HTTP/RPC
      // entries and is never called from a WebSocket mute frame.
      this.setConnectionMuted(conn, frame.muted);
    } catch (error) {
      this.logError('per-connection mute failed', error);
      this.sendWsError(conn, 'internal', '切换静音失败');
    }
  }

  private handlePingFrame(conn: ClientConnection, frame: Record<string, unknown>): void {
    const t = frame.t;
    if (t !== undefined && (typeof t !== 'number' || !Number.isFinite(t))) {
      this.sendWsError(conn, 'bad-frame', 'ping.t 必须是有限数字');
      return;
    }
    this.sendControl(conn, t === undefined ? { type: 'pong' } : { type: 'pong', t }, 'pong');
  }
}
