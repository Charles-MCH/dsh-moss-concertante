/**
 * Read-only voice activity stream — contract v1 and its pure tracker.
 *
 * This module is transport-agnostic and has no dependency on the gateway,
 * MossConnection or any DSH service. `VoiceActivityTracker` derives a coarse
 * semantic phase (`idle/listening/thinking/speaking/connecting/reconnecting/
 * error`) plus orthogonal flags from the manager's existing signals.
 *
 * Privacy / memory boundary: the tracker stores ONLY identifiers, enum values,
 * counters and timestamps. It never receives PCM, transcript text, tool names
 * or arguments, interaction payloads, credentials or error messages. The only
 * error datum is a bounded machine `code`.
 *
 * A snapshot is authoritative state; a delta carries the one-shot event that
 * changed it. Every accepted change publishes exactly one delta (phase changes
 * always do). All listeners are called synchronously inside try/catch and are
 * never awaited, so a slow or throwing observer cannot affect the voice path.
 */
import type { CallState } from './types.js';
export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'connecting' | 'reconnecting' | 'error';
export type VoiceRunKind = 'speech' | 'backchannel' | 'unknown';
export type VoiceRunIdSource = 'moss' | 'local';
export type VoiceRunAudio = 'pending' | 'streaming' | 'scopeEnded' | 'ended';
export type VoicePlaybackState = 'host-sent' | 'played-run' | 'interrupted' | 'auto-completed';
export type VoiceRunEndReason = 'ended' | 'done' | 'interrupted' | 'audio-stop' | 'barge-in' | 'hangup' | 'reconnect';
export type VoiceBargeInSource = 'local' | 'moss';
export interface VoicePending {
    /** All pending interactions (`approvals + questions`). */
    interactions: number;
    approvals: number;
    questions: number;
    credentials: number;
}
export interface VoiceActivityRun {
    runId: string;
    runIdSource: VoiceRunIdSource;
    turnId: string | null;
    kind: VoiceRunKind;
    audio: VoiceRunAudio;
}
export interface VoiceActivityPlayback {
    runId: string;
    state: VoicePlaybackState;
    at: number;
}
export type VoiceActivityDelta = {
    event: 'input.speech.started';
} | {
    event: 'input.speech.stopped';
} | {
    event: 'input.completed';
    outcome: string | null;
    runId: string | null;
} | {
    event: 'response.created';
    kind: 'speech' | 'backchannel' | 'unknown';
    runId: string;
    runIdSource: 'moss' | 'local';
    turnId: string | null;
} | {
    event: 'audio.started';
    runId: string;
    turnId: string | null;
} | {
    event: 'audio.scopeEnd';
    runId: string;
} | {
    event: 'run.end';
    runId: string;
    reason: 'ended' | 'done' | 'interrupted' | 'audio-stop' | 'barge-in' | 'hangup' | 'reconnect';
} | {
    event: 'barge-in';
    source: 'local' | 'moss';
    runId: string | null;
} | {
    event: 'playback';
    runId: string;
    state: 'host-sent' | 'played-run' | 'interrupted' | 'auto-completed';
} | {
    event: 'tool';
    active: number;
} | {
    event: 'interaction';
    pending: {
        interactions: number;
        approvals: number;
        questions: number;
        credentials: number;
    };
} | {
    event: 'mute';
    muted: boolean;
} | {
    event: 'state';
    callState: string;
    callEpoch: number;
    callId: string | null;
    recoverable: boolean;
} | {
    event: 'error';
    code: string;
    recoverable: boolean;
};
export interface VoiceActivityEvent {
    v: 1;
    seq: number;
    at: number;
    type: 'snapshot' | 'delta';
    phase: VoicePhase;
    prevPhase: VoicePhase | null;
    reason: string;
    since: number;
    callState: CallState;
    callEpoch: number;
    callId: string | null;
    recoverable: boolean;
    standby: boolean;
    muted: boolean;
    listening: boolean;
    thinking: boolean;
    speaking: boolean;
    toolActive: number;
    pending: {
        interactions: number;
        approvals: number;
        questions: number;
        credentials: number;
    };
    run: null | {
        runId: string;
        runIdSource: 'moss' | 'local';
        turnId: string | null;
        kind: 'speech' | 'backchannel' | 'unknown';
        audio: 'pending' | 'streaming' | 'scopeEnded' | 'ended';
    };
    playback: null | {
        runId: string;
        state: 'host-sent' | 'played-run' | 'interrupted' | 'auto-completed';
        at: number;
    };
    lastError: null | {
        code: string;
    };
    delta: null | VoiceActivityDelta;
}
export declare const VOICE_ACTIVITY_VERSION: 1;
/** No `input.speech.stopped` arrives when the service/VAD drops the utterance: 15 s without any listening-clearing signal ends `listening`. */
export declare const VOICE_LISTENING_WATCHDOG_MS = 15000;
/** Thinking without an active run, a tool round or a pending interaction returns to idle after 10 s. */
export declare const VOICE_THINKING_IDLE_MS = 10000;
/** `offline` is only published when it survives this merge window (fatal errors go offline → error). */
export declare const VOICE_OFFLINE_MERGE_MS = 300;
/** Bound of the per-epoch run map (oldest ended runs are evicted first). */
export declare const VOICE_ACTIVITY_MAX_RUNS = 256;
export interface VoicePhaseInput {
    callState: CallState;
    listening: boolean;
    speaking: boolean;
    thinking: boolean;
}
/**
 * Priority: error > reconnecting > connecting > listening > speaking > thinking > idle.
 * `offline` has no phase of its own (it falls through to idle; `callState`
 * carries the truth); `paused` is standby and contributes no phase by itself.
 */
export declare function deriveVoicePhase(input: VoicePhaseInput): VoicePhase;
export interface VoiceActivityErrorState {
    code: string;
    recoverable: boolean;
}
/**
 * Everything the manager samples from its own public state on a state
 * notification. `pending.interactions` is the total of the approval/question
 * breakdown; `error` mirrors `lastError` without its message.
 */
export interface VoiceActivitySample {
    callState: CallState;
    callEpoch: number;
    callId: string | null;
    recoverable: boolean;
    muted: boolean;
    pending: VoicePending;
    toolActive: number;
    error: VoiceActivityErrorState | null;
}
export interface VoiceActivityTimers {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export interface VoiceActivityTrackerOptions {
    /** Clock (epoch ms). Defaults to Date.now. */
    now?: () => number;
    /** Timer adapter (tests inject a manual clock). Defaults to unref'ed global timers. */
    timers?: VoiceActivityTimers;
    listeningWatchdogMs?: number;
    thinkingIdleMs?: number;
    offlineMergeMs?: number;
    maxRuns?: number;
}
export interface VoiceActivityResponseCreatedInput {
    kind: VoiceRunKind;
    runId: string;
    runIdSource: VoiceRunIdSource;
    turnId: string | null;
    /**
     * True when `runId` is only a placeholder for an id-less `response.created`
     * (the manager pre-allocated a local run id). A provisional run is re-keyed
     * (or dropped) when the real run id arrives via audio / a later response
     * signal, so it never lingers as a permanently pending run.
     */
    provisional?: boolean;
    /** Call generation that produced this signal. Signals from another epoch are ignored. */
    callEpoch?: number;
}
export interface VoiceActivityAudioChunkInput {
    runId: string;
    turnId: string | null;
    /** The true-terminal carrier chunk (`last:true`). Never ends a run by itself. */
    last?: boolean;
    /** `response.audio.done` scope end on this flushed chunk. */
    scopeEnd?: boolean;
    /** Call generation that produced this chunk. Signals from another epoch are ignored. */
    callEpoch?: number;
}
/**
 * Pure voice-activity state machine. Feed it with coarse events (the manager
 * does this from its existing signals); subscribe to get contract-v1 deltas;
 * call `getSnapshot()` for the authoritative current state.
 */
export declare class VoiceActivityTracker {
    private readonly now;
    private readonly timers;
    private readonly listeningWatchdogMs;
    private readonly thinkingIdleMs;
    private readonly offlineMergeMs;
    private readonly maxRuns;
    private seq;
    private phase;
    private since;
    private callState;
    private callEpoch;
    private callId;
    private recoverable;
    private muted;
    private pending;
    private toolActive;
    private listening;
    private thinking;
    private readonly runs;
    private playback;
    private lastError;
    private readonly listeners;
    private listeningTimer;
    private thinkingTimer;
    private offlineTimer;
    private pendingOffline;
    private disposed;
    constructor(options?: VoiceActivityTrackerOptions);
    /** Subscribe to delta events. Returns an unsubscribe function. Listener errors are swallowed. */
    subscribe(listener: (event: VoiceActivityEvent) => void): () => void;
    /** Number of subscribed listeners (diagnostics / tests). */
    listenerCount(): number;
    /** Authoritative current state. `seq` is the seq of the most recently published delta (0 initially). */
    getSnapshot(): VoiceActivityEvent;
    /** Stop all timers and drop every listener and run record. Idempotent. */
    dispose(): void;
    /**
     * Apply one sampled manager state. Only changed fields produce deltas, so
     * repeated `notifyState()` notifications for the same state are free.
     */
    observeSample(sample: VoiceActivitySample): void;
    /** Report a new lastError code (`recoverable:false` = fatal / not retryable). */
    observeError(code: string, recoverable: boolean): void;
    observeSpeechStarted(callEpoch?: number): void;
    observeSpeechStopped(callEpoch?: number): void;
    observeInputCompleted(outcome: string | null, runId: string | null, callEpoch?: number): void;
    observeResponseCreated(input: VoiceActivityResponseCreatedInput): void;
    /**
     * One flushed downstream audio chunk (manager `onAudioOut` timing — one
     * buffered chunk later than MOSS receive). Only the first chunk of an audio
     * scope (or a reopened scope) publishes `audio.started`; a `scopeEnd:true`
     * chunk also publishes `audio.scopeEnd`. `last:true` never ends the run by
     * itself: true terminals are reported through `observeRunEnd`/barge-in.
     */
    observeAudioChunk(input: VoiceActivityAudioChunkInput): void;
    /**
     * A run truly ended. Idempotent per run (duplicate terminals emit nothing).
     * Reasons follow contract v1; callers map internal timeout reasons to one of
     * the public reasons before calling.
     */
    observeRunEnd(runId: string, reason: VoiceRunEndReason, callEpoch?: number, turnId?: string | null): void;
    /** End every active run with `reason` (hangup / reconnect teardown). Emits one run.end per ended run. */
    observeEndActiveRuns(reason: VoiceRunEndReason, callEpoch?: number): void;
    /**
     * Barge-in. Emits one `barge-in` delta first, then `run.end` for every run
     * it terminated: local barge-in ends with reason `barge-in`, an upstream
     * (`moss`) barge-in with reason `interrupted`. A null runId targets every
     * active run (local user interrupt with no known audio run).
     */
    observeBargeIn(source: VoiceBargeInSource, runId: string | null, callEpoch?: number, turnId?: string | null): void;
    /**
     * Run-level playback state. `host-sent` is emitted from `observeAudioChunk`;
     * `played-run` / `interrupted` come from real client receipts; `auto-completed`
     * is the Host's fallback receipt and must never be presented as real playback.
     */
    observePlayback(runId: string, state: VoicePlaybackState, callEpoch?: number): void;
    /** A signal without an epoch is accepted (direct tracker use); a tagged signal must match the current call generation. */
    private epochMatches;
    /**
     * A provisional run is a placeholder created for an id-less
     * `response.created`. Prefer a placeholder of the same turn; otherwise only
     * an unambiguous single placeholder can be matched.
     */
    private findProvisionalRun;
    /**
     * Settle a placeholder when a real run id shows up:
     * - re-key it to the real id when that run is not known yet (keeps kind/turn),
     * - drop it when the real run already exists (it was never real).
     */
    private resolveProvisionalRun;
    private computePhase;
    private stateDelta;
    private isSpeaking;
    private hasActiveNonBackchannelRun;
    private hasPendingAudioNonBackchannelRun;
    private pendingTotal;
    private currentRunView;
    private touchRun;
    private evictRuns;
    private refreshThinkingAfterRunChange;
    private onToolActiveChanged;
    private applyCallStateTransition;
    private endAllActiveRuns;
    private discardActiveRuns;
    private armListeningTimer;
    private clearListeningTimer;
    private syncThinkingWatchdog;
    private clearThinkingTimer;
    private scheduleOfflineCommit;
    private clearOfflineTimer;
    private commitOffline;
    private clearListening;
    private buildEvent;
    private emitDelta;
}
