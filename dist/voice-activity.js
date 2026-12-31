export const VOICE_ACTIVITY_VERSION = 1;
/** No `input.speech.stopped` arrives when the service/VAD drops the utterance: 15 s without any listening-clearing signal ends `listening`. */
export const VOICE_LISTENING_WATCHDOG_MS = 15_000;
/** Thinking without an active run, a tool round or a pending interaction returns to idle after 10 s. */
export const VOICE_THINKING_IDLE_MS = 10_000;
/** `offline` is only published when it survives this merge window (fatal errors go offline → error). */
export const VOICE_OFFLINE_MERGE_MS = 300;
/** Bound of the per-epoch run map (oldest ended runs are evicted first). */
export const VOICE_ACTIVITY_MAX_RUNS = 256;
/**
 * Priority: error > reconnecting > connecting > listening > speaking > thinking > idle.
 * `offline` has no phase of its own (it falls through to idle; `callState`
 * carries the truth); `paused` is standby and contributes no phase by itself.
 */
export function deriveVoicePhase(input) {
    const callState = input.callState;
    if (callState === 'error')
        return 'error';
    if (callState === 'reconnecting')
        return 'reconnecting';
    if (callState === 'connecting')
        return 'connecting';
    if (input.listening === true)
        return 'listening';
    if (input.speaking === true)
        return 'speaking';
    if (input.thinking === true)
        return 'thinking';
    return 'idle';
}
const EMPTY_PENDING = Object.freeze({ interactions: 0, approvals: 0, questions: 0, credentials: 0 });
const DEFAULT_TIMERS = {
    setTimeout(callback, ms) {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return handle;
    },
    clearTimeout(handle) {
        clearTimeout(handle);
    },
};
const CALL_STATES = ['idle', 'connecting', 'attached', 'paused', 'reconnecting', 'offline', 'error'];
function normalizeCallState(value) {
    return typeof value === 'string' && CALL_STATES.includes(value) ? value : 'idle';
}
function normalizeRunKind(value) {
    return value === 'speech' || value === 'backchannel' ? value : 'unknown';
}
function normalizeRunIdSource(value) {
    return value === 'local' ? 'local' : 'moss';
}
function normalizeTurnId(value) {
    return typeof value === 'string' && value.length > 0 ? value : null;
}
/** Content-free machine-code shape accepted for `input.completed.outcome`. */
const VOICE_OUTCOME_PATTERN = /^[a-z0-9_.:-]{1,64}$/;
/**
 * `input.completed.outcome` is a machine code only. Anything outside the
 * allowlisted shape (free text, uppercase, whitespace, oversize, ...) is
 * normalised to the neutral `'unknown'`; absent stays `null`.
 */
function normalizeOutcome(value) {
    if (value === null || value === undefined)
        return null;
    return typeof value === 'string' && VOICE_OUTCOME_PATTERN.test(value) ? value : 'unknown';
}
function finitePositive(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
function finiteNonNegative(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}
function countOf(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function normalizePending(value) {
    return {
        interactions: countOf(value?.interactions),
        approvals: countOf(value?.approvals),
        questions: countOf(value?.questions),
        credentials: countOf(value?.credentials),
    };
}
function samePending(a, b) {
    return a.interactions === b.interactions
        && a.approvals === b.approvals
        && a.questions === b.questions
        && a.credentials === b.credentials;
}
function normalizeError(value) {
    if (value === null || value === undefined || typeof value !== 'object')
        return null;
    if (typeof value.code !== 'string' || value.code.length === 0)
        return null;
    return { code: value.code, recoverable: value.recoverable === true };
}
function sameError(a, b) {
    if (a === null || b === null)
        return a === b;
    return a.code === b.code && a.recoverable === b.recoverable;
}
/* -------------------------------------------------------------------------- */
/* Tracker                                                                    */
/* -------------------------------------------------------------------------- */
/**
 * Pure voice-activity state machine. Feed it with coarse events (the manager
 * does this from its existing signals); subscribe to get contract-v1 deltas;
 * call `getSnapshot()` for the authoritative current state.
 */
export class VoiceActivityTracker {
    now;
    timers;
    listeningWatchdogMs;
    thinkingIdleMs;
    offlineMergeMs;
    maxRuns;
    seq = 0;
    phase = 'idle';
    since;
    callState = 'idle';
    callEpoch = 0;
    callId = null;
    recoverable = false;
    muted = false;
    pending = { ...EMPTY_PENDING };
    toolActive = 0;
    listening = false;
    thinking = false;
    runs = new Map();
    playback = null;
    lastError = null;
    listeners = new Set();
    listeningTimer = null;
    thinkingTimer = null;
    offlineTimer = null;
    pendingOffline = null;
    disposed = false;
    constructor(options = {}) {
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        this.timers = options.timers ?? DEFAULT_TIMERS;
        this.listeningWatchdogMs = finitePositive(options.listeningWatchdogMs, VOICE_LISTENING_WATCHDOG_MS);
        this.thinkingIdleMs = finitePositive(options.thinkingIdleMs, VOICE_THINKING_IDLE_MS);
        this.offlineMergeMs = finiteNonNegative(options.offlineMergeMs, VOICE_OFFLINE_MERGE_MS);
        this.maxRuns = Math.max(1, Math.floor(finitePositive(options.maxRuns, VOICE_ACTIVITY_MAX_RUNS)));
        this.since = this.now();
    }
    /* ----- subscription / snapshot ------------------------------------------ */
    /** Subscribe to delta events. Returns an unsubscribe function. Listener errors are swallowed. */
    subscribe(listener) {
        if (typeof listener !== 'function' || this.disposed)
            return () => undefined;
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
    /** Number of subscribed listeners (diagnostics / tests). */
    listenerCount() {
        return this.listeners.size;
    }
    /** Authoritative current state. `seq` is the seq of the most recently published delta (0 initially). */
    getSnapshot() {
        const at = this.now();
        const phase = this.computePhase();
        return this.buildEvent('snapshot', at, phase, null, 'snapshot', null);
    }
    /** Stop all timers and drop every listener and run record. Idempotent. */
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.clearListeningTimer();
        this.clearThinkingTimer();
        this.clearOfflineTimer();
        this.pendingOffline = null;
        this.listeners.clear();
        this.runs.clear();
        this.playback = null;
    }
    /* ----- manager state sample --------------------------------------------- */
    /**
     * Apply one sampled manager state. Only changed fields produce deltas, so
     * repeated `notifyState()` notifications for the same state are free.
     */
    observeSample(sample) {
        if (this.disposed || sample === null || typeof sample !== 'object')
            return;
        try {
            const incomingCallState = normalizeCallState(sample.callState);
            const incomingEpoch = typeof sample.callEpoch === 'number' && Number.isFinite(sample.callEpoch) && sample.callEpoch >= 0
                ? Math.floor(sample.callEpoch)
                : this.callEpoch;
            const incomingCallId = typeof sample.callId === 'string' && sample.callId.length > 0 ? sample.callId : null;
            const incomingRecoverable = sample.recoverable === true;
            const incomingMuted = sample.muted === true;
            const incomingPending = normalizePending(sample.pending);
            const incomingTool = countOf(sample.toolActive);
            const incomingError = normalizeError(sample.error);
            const epochChanged = incomingEpoch !== this.callEpoch;
            if (epochChanged) {
                // A new call generation isolates runs: old-epoch runs are dropped
                // without run.end events; nothing from the old generation can bleed
                // into the new one. seq intentionally keeps counting.
                this.clearOfflineTimer();
                this.pendingOffline = null;
                this.callEpoch = incomingEpoch;
                this.callState = incomingCallState;
                this.callId = incomingCallId;
                this.recoverable = incomingRecoverable;
                this.runs.clear();
                this.playback = null;
                this.listening = false;
                this.clearListeningTimer();
                this.thinking = false;
                this.clearThinkingTimer();
                this.emitDelta(this.stateDelta(), 'state');
            }
            else if (incomingCallState === 'offline' && this.callState !== 'offline') {
                // offline merge window: never publish it immediately. A newer state
                // arriving inside the window discards it (fatal errors go offline →
                // error). Only the first offline starts the window.
                if (this.pendingOffline === null) {
                    this.pendingOffline = {
                        callState: 'offline',
                        callEpoch: incomingEpoch,
                        callId: incomingCallId,
                        recoverable: incomingRecoverable,
                    };
                    if (this.offlineMergeMs <= 0)
                        this.commitOffline();
                    else
                        this.scheduleOfflineCommit();
                }
                else {
                    this.pendingOffline.callId = incomingCallId;
                    this.pendingOffline.recoverable = incomingRecoverable;
                }
            }
            else {
                // Any newer (non-offline, or already-published offline) state discards
                // a pending offline blink before it is ever emitted.
                if (this.pendingOffline !== null) {
                    this.clearOfflineTimer();
                    this.pendingOffline = null;
                }
                const stateChanged = incomingCallState !== this.callState;
                const metaChanged = incomingCallId !== this.callId || incomingRecoverable !== this.recoverable;
                if (stateChanged || metaChanged) {
                    const prevState = this.callState;
                    this.callState = incomingCallState;
                    this.callId = incomingCallId;
                    this.recoverable = incomingRecoverable;
                    const deferred = [];
                    if (this.callState !== 'attached')
                        this.clearListening();
                    if (stateChanged)
                        this.applyCallStateTransition(prevState, this.callState, deferred);
                    // Emit the state delta after side effects so its flags are final;
                    // run.end events caused by the transition follow it.
                    this.emitDelta(this.stateDelta(), 'state');
                    for (const delta of deferred)
                        this.emitDelta(delta, 'run.end');
                }
            }
            if (incomingTool !== this.toolActive) {
                this.toolActive = incomingTool;
                this.onToolActiveChanged();
                this.syncThinkingWatchdog();
                this.emitDelta({ event: 'tool', active: incomingTool }, 'tool');
            }
            if (!samePending(incomingPending, this.pending)) {
                this.pending = incomingPending;
                this.syncThinkingWatchdog();
                this.emitDelta({ event: 'interaction', pending: { ...incomingPending } }, 'interaction');
            }
            if (incomingMuted !== this.muted) {
                this.muted = incomingMuted;
                this.emitDelta({ event: 'mute', muted: incomingMuted }, 'mute');
            }
            if (!sameError(incomingError, this.lastError)) {
                this.lastError = incomingError;
                if (incomingError !== null) {
                    this.emitDelta({ event: 'error', code: incomingError.code, recoverable: incomingError.recoverable }, 'error');
                }
            }
        }
        catch {
            /* an observer must never affect the voice path */
        }
    }
    /** Report a new lastError code (`recoverable:false` = fatal / not retryable). */
    observeError(code, recoverable) {
        if (this.disposed || typeof code !== 'string' || code.length === 0)
            return;
        const next = { code, recoverable: recoverable === true };
        if (sameError(next, this.lastError))
            return;
        this.lastError = next;
        this.emitDelta({ event: 'error', code: next.code, recoverable: next.recoverable }, 'error');
    }
    /* ----- input / response events ------------------------------------------ */
    observeSpeechStarted(callEpoch) {
        if (this.disposed || !this.epochMatches(callEpoch))
            return;
        this.listening = true;
        this.armListeningTimer();
        this.emitDelta({ event: 'input.speech.started' }, 'input.speech.started');
    }
    observeSpeechStopped(callEpoch) {
        if (this.disposed || !this.epochMatches(callEpoch))
            return;
        this.listening = false;
        this.clearListeningTimer();
        if (!this.isSpeaking())
            this.thinking = true;
        this.syncThinkingWatchdog();
        this.emitDelta({ event: 'input.speech.stopped' }, 'input.speech.stopped');
    }
    observeInputCompleted(outcome, runId, callEpoch) {
        if (this.disposed || !this.epochMatches(callEpoch))
            return;
        this.listening = false;
        this.clearListeningTimer();
        if (!this.isSpeaking())
            this.thinking = true;
        this.syncThinkingWatchdog();
        this.emitDelta({
            event: 'input.completed',
            outcome: normalizeOutcome(outcome),
            runId: typeof runId === 'string' && runId.length > 0 ? runId : null,
        }, 'input.completed');
    }
    observeResponseCreated(input) {
        if (this.disposed || input === null || typeof input !== 'object')
            return;
        if (!this.epochMatches(input.callEpoch))
            return;
        const runId = typeof input.runId === 'string' && input.runId.length > 0 ? input.runId : null;
        if (runId === null)
            return;
        const kind = normalizeRunKind(input.kind);
        const runIdSource = normalizeRunIdSource(input.runIdSource);
        const turnId = normalizeTurnId(input.turnId);
        const provisional = input.provisional === true;
        if (!provisional) {
            // A real run id settles any placeholder pre-allocated for the same turn.
            const resolved = this.resolveProvisionalRun(runId, turnId);
            if (resolved === 'dropped') {
                this.refreshThinkingAfterRunChange();
                this.syncThinkingWatchdog();
            }
        }
        let run = this.runs.get(runId);
        if (run === undefined) {
            run = { runId, runIdSource, turnId, kind, audio: 'pending', active: true, provisional };
            this.runs.set(runId, run);
            this.evictRuns();
        }
        else {
            if (!run.active) {
                // A continuation / reused run id starts a fresh response.
                run.active = true;
                run.audio = 'pending';
            }
            run.kind = kind;
            run.runIdSource = runIdSource;
            if (turnId !== null)
                run.turnId = turnId;
            run.provisional = provisional;
            this.touchRun(run);
        }
        if (kind === 'speech') {
            // A speech response is created only after the utterance ended.
            this.listening = false;
            this.clearListeningTimer();
            if (!this.isSpeaking())
                this.thinking = true;
        }
        this.syncThinkingWatchdog();
        this.emitDelta({ event: 'response.created', kind, runId, runIdSource, turnId }, 'response.created');
    }
    /**
     * One flushed downstream audio chunk (manager `onAudioOut` timing — one
     * buffered chunk later than MOSS receive). Only the first chunk of an audio
     * scope (or a reopened scope) publishes `audio.started`; a `scopeEnd:true`
     * chunk also publishes `audio.scopeEnd`. `last:true` never ends the run by
     * itself: true terminals are reported through `observeRunEnd`/barge-in.
     */
    observeAudioChunk(input) {
        if (this.disposed || input === null || typeof input !== 'object')
            return;
        if (!this.epochMatches(input.callEpoch))
            return;
        const runId = typeof input.runId === 'string' && input.runId.length > 0 ? input.runId : null;
        if (runId === null)
            return;
        const turnId = normalizeTurnId(input.turnId);
        const last = input.last === true;
        const scopeEnd = input.scopeEnd === true && !last;
        let run = this.runs.get(runId);
        if (run !== undefined) {
            // Real audio settles the record: it is no longer a placeholder.
            run.provisional = false;
        }
        // A real chunk for another id settles (re-keys or drops) any placeholder
        // pre-allocated by an id-less `response.created` for the same turn.
        const resolved = this.resolveProvisionalRun(runId, turnId);
        if (resolved === 'dropped') {
            this.refreshThinkingAfterRunChange();
            this.syncThinkingWatchdog();
        }
        run = this.runs.get(runId);
        if (run === undefined) {
            // A terminal carrier for a run we never saw created must not fabricate
            // an active (speaking) run out of thin air.
            if (last)
                return;
            run = {
                runId,
                runIdSource: runId.startsWith('local-run-') ? 'local' : 'moss',
                turnId,
                kind: 'unknown',
                audio: 'pending',
                active: true,
                provisional: false,
            };
            this.runs.set(runId, run);
            this.evictRuns();
        }
        else if (!run.active) {
            // A terminal carrier chunk flushed after the run truly ended is trailing
            // audio for clients; it must not reopen the run or re-enter speaking.
            if (last)
                return;
            // Continuation audio for a truly-ended run reopens it (manager reopens
            // `endedAudioRuns` in onConnectionAudio as well).
            run.active = true;
            run.audio = 'pending';
            if (turnId !== null)
                run.turnId = turnId;
        }
        if (turnId !== null && run.turnId === null)
            run.turnId = turnId;
        if (run.audio === 'pending' || run.audio === 'scopeEnded') {
            run.audio = 'streaming';
            this.touchRun(run);
            if (run.kind !== 'backchannel' && this.toolActive === 0)
                this.thinking = false;
            this.syncThinkingWatchdog();
            this.emitDelta({ event: 'audio.started', runId, turnId: run.turnId }, 'audio.started');
            // "host-sent": the Host has handed real downstream audio for this run to
            // its audio-out subscribers. This is not a playback receipt.
            this.observePlayback(runId, 'host-sent');
        }
        else {
            this.touchRun(run);
        }
        if (scopeEnd) {
            run.audio = 'scopeEnded';
            this.touchRun(run);
            this.emitDelta({ event: 'audio.scopeEnd', runId }, 'audio.scopeEnd');
        }
    }
    /**
     * A run truly ended. Idempotent per run (duplicate terminals emit nothing).
     * Reasons follow contract v1; callers map internal timeout reasons to one of
     * the public reasons before calling.
     */
    observeRunEnd(runId, reason, callEpoch, turnId) {
        if (this.disposed || typeof runId !== 'string' || runId.length === 0)
            return;
        if (!this.epochMatches(callEpoch))
            return;
        const normalizedReason = normalizeRunEndReason(reason);
        const normalizedTurn = normalizeTurnId(turnId);
        const delta = { event: 'run.end', runId, reason: normalizedReason };
        let run = this.runs.get(runId);
        if (run !== undefined)
            run.provisional = false;
        // A terminal for a real run id settles a placeholder pre-allocated for the
        // same turn (re-key when the run is new, drop when the real run exists).
        const resolved = this.resolveProvisionalRun(runId, normalizedTurn);
        if (resolved === 'dropped') {
            this.refreshThinkingAfterRunChange();
            this.syncThinkingWatchdog();
        }
        run = this.runs.get(runId);
        if (run === undefined) {
            // Terminal for a run we never saw created: expose it as an ended run so
            // the snapshot still converges. Other active runs are NOT disturbed: the
            // aggregate decides whether we are still waiting for their audio.
            run = {
                runId,
                runIdSource: runId.startsWith('local-run-') ? 'local' : 'moss',
                turnId: null,
                kind: 'unknown',
                audio: 'ended',
                active: false,
                provisional: false,
            };
            this.runs.set(runId, run);
            this.evictRuns();
            this.refreshThinkingAfterRunChange();
        }
        else if (!run.active) {
            return;
        }
        else {
            run.active = false;
            run.audio = 'ended';
            this.touchRun(run);
            if (run.kind !== 'backchannel')
                this.refreshThinkingAfterRunChange();
        }
        this.syncThinkingWatchdog();
        this.emitDelta(delta, 'run.end');
    }
    /** End every active run with `reason` (hangup / reconnect teardown). Emits one run.end per ended run. */
    observeEndActiveRuns(reason, callEpoch) {
        if (this.disposed || !this.epochMatches(callEpoch))
            return;
        const normalizedReason = normalizeRunEndReason(reason);
        if (normalizedReason === 'hangup' || normalizedReason === 'reconnect') {
            this.listening = false;
            this.clearListeningTimer();
        }
        const deferred = [];
        this.endAllActiveRuns(normalizedReason, deferred);
        if (this.toolActive === 0 && !this.hasActiveNonBackchannelRun())
            this.thinking = false;
        this.syncThinkingWatchdog();
        for (const delta of deferred)
            this.emitDelta(delta, 'run.end');
    }
    /**
     * Barge-in. Emits one `barge-in` delta first, then `run.end` for every run
     * it terminated: local barge-in ends with reason `barge-in`, an upstream
     * (`moss`) barge-in with reason `interrupted`. A null runId targets every
     * active run (local user interrupt with no known audio run).
     */
    observeBargeIn(source, runId, callEpoch, turnId) {
        if (this.disposed || !this.epochMatches(callEpoch))
            return;
        const src = source === 'moss' ? 'moss' : 'local';
        const id = typeof runId === 'string' && runId.length > 0 ? runId : null;
        const normalizedTurn = normalizeTurnId(turnId);
        const endReason = src === 'local' ? 'barge-in' : 'interrupted';
        const deferred = [];
        if (id === null) {
            this.endAllActiveRuns(endReason, deferred);
            if (this.toolActive === 0 && !this.hasActiveNonBackchannelRun())
                this.thinking = false;
        }
        else {
            let run = this.runs.get(id);
            if (run !== undefined)
                run.provisional = false;
            const resolved = this.resolveProvisionalRun(id, normalizedTurn);
            if (resolved === 'dropped') {
                this.refreshThinkingAfterRunChange();
                this.syncThinkingWatchdog();
            }
            run = this.runs.get(id);
            if (run === undefined) {
                // Keep the snapshot convergent and make a trailing last:true carrier
                // for this run a no-op: record the run as ended. Other active runs keep
                // their own state: the aggregate decides thinking, not this ghost.
                const ended = {
                    runId: id,
                    runIdSource: id.startsWith('local-run-') ? 'local' : 'moss',
                    turnId: null,
                    kind: 'unknown',
                    audio: 'ended',
                    active: false,
                    provisional: false,
                };
                this.runs.set(id, ended);
                this.evictRuns();
                this.refreshThinkingAfterRunChange();
                deferred.push({ event: 'run.end', runId: id, reason: endReason });
            }
            else if (run.active) {
                run.active = false;
                run.audio = 'ended';
                this.touchRun(run);
                if (run.kind !== 'backchannel')
                    this.refreshThinkingAfterRunChange();
                deferred.push({ event: 'run.end', runId: id, reason: endReason });
            }
        }
        this.syncThinkingWatchdog();
        this.emitDelta({ event: 'barge-in', source: src, runId: id }, 'barge-in');
        for (const delta of deferred)
            this.emitDelta(delta, 'run.end');
    }
    /**
     * Run-level playback state. `host-sent` is emitted from `observeAudioChunk`;
     * `played-run` / `interrupted` come from real client receipts; `auto-completed`
     * is the Host's fallback receipt and must never be presented as real playback.
     */
    observePlayback(runId, state, callEpoch) {
        if (this.disposed || typeof runId !== 'string' || runId.length === 0)
            return;
        if (!this.epochMatches(callEpoch))
            return;
        const normalized = normalizePlaybackState(state);
        if (normalized === null)
            return;
        const at = this.now();
        this.playback = { runId, state: normalized, at };
        this.emitDelta({ event: 'playback', runId, state: normalized }, 'playback');
    }
    /* ----- internals -------------------------------------------------------- */
    /** A signal without an epoch is accepted (direct tracker use); a tagged signal must match the current call generation. */
    epochMatches(callEpoch) {
        return callEpoch === undefined || callEpoch === this.callEpoch;
    }
    /**
     * A provisional run is a placeholder created for an id-less
     * `response.created`. Prefer a placeholder of the same turn; otherwise only
     * an unambiguous single placeholder can be matched.
     */
    findProvisionalRun(runId, turnId) {
        let single = null;
        let count = 0;
        let byTurn = null;
        for (const run of this.runs.values()) {
            if (!run.provisional || !run.active || run.runId === runId)
                continue;
            count += 1;
            single = run;
            if (turnId !== null && run.turnId === turnId)
                byTurn = run;
        }
        if (byTurn !== null)
            return byTurn;
        return count === 1 ? single : null;
    }
    /**
     * Settle a placeholder when a real run id shows up:
     * - re-key it to the real id when that run is not known yet (keeps kind/turn),
     * - drop it when the real run already exists (it was never real).
     */
    resolveProvisionalRun(runId, turnId) {
        const candidate = this.findProvisionalRun(runId, turnId);
        if (candidate === null)
            return 'none';
        this.runs.delete(candidate.runId);
        if (this.runs.has(runId))
            return 'dropped';
        candidate.runId = runId;
        candidate.provisional = false;
        this.runs.set(runId, candidate);
        return 'rekeyed';
    }
    computePhase() {
        return deriveVoicePhase({
            callState: this.callState,
            listening: this.listening,
            speaking: this.isSpeaking(),
            thinking: this.thinking,
        });
    }
    stateDelta() {
        return {
            event: 'state',
            callState: this.callState,
            callEpoch: this.callEpoch,
            callId: this.callId,
            recoverable: this.recoverable,
        };
    }
    isSpeaking() {
        for (const run of this.runs.values()) {
            if (!run.active)
                continue;
            if (run.kind === 'backchannel')
                continue;
            if (run.audio === 'streaming' || run.audio === 'scopeEnded')
                return true;
        }
        return false;
    }
    hasActiveNonBackchannelRun() {
        for (const run of this.runs.values()) {
            if (run.active && run.kind !== 'backchannel')
                return true;
        }
        return false;
    }
    hasPendingAudioNonBackchannelRun() {
        for (const run of this.runs.values()) {
            if (run.active && run.kind !== 'backchannel' && run.audio === 'pending')
                return true;
        }
        return false;
    }
    pendingTotal() {
        const p = this.pending;
        return Math.max(p.interactions, p.approvals + p.questions) + p.credentials;
    }
    currentRunView() {
        let fallback = null;
        for (const run of this.runs.values())
            fallback = run; // last inserted = most recently touched
        if (fallback === null)
            return null;
        let active = null;
        for (const run of this.runs.values()) {
            if (run.active)
                active = run;
        }
        const chosen = active ?? fallback;
        return { runId: chosen.runId, runIdSource: chosen.runIdSource, turnId: chosen.turnId, kind: chosen.kind, audio: chosen.audio };
    }
    touchRun(run) {
        this.runs.delete(run.runId);
        this.runs.set(run.runId, run);
    }
    evictRuns() {
        while (this.runs.size > this.maxRuns) {
            let victim = null;
            for (const [id, run] of this.runs) {
                if (!run.active) {
                    victim = id;
                    break;
                }
            }
            if (victim === null) {
                const first = this.runs.keys().next();
                if (first.done)
                    break;
                victim = first.value;
            }
            this.runs.delete(victim);
        }
    }
    refreshThinkingAfterRunChange() {
        if (this.toolActive > 0) {
            this.thinking = true;
            return;
        }
        if (this.hasActiveNonBackchannelRun()) {
            // Another response is still in progress: thinking while it has not
            // started speaking, not otherwise.
            this.thinking = this.hasPendingAudioNonBackchannelRun();
            return;
        }
        this.thinking = false;
    }
    onToolActiveChanged() {
        if (this.toolActive > 0) {
            this.thinking = true;
            return;
        }
        if (this.hasActiveNonBackchannelRun()) {
            this.thinking = this.hasPendingAudioNonBackchannelRun();
            return;
        }
        // No active run: keep thinking (if set) until the 10 s idle watchdog fires.
    }
    applyCallStateTransition(_prevState, nextState, deferred) {
        switch (nextState) {
            case 'reconnecting':
                this.endAllActiveRuns('reconnect', deferred);
                break;
            case 'offline':
                this.endAllActiveRuns('reconnect', deferred);
                this.thinking = false;
                break;
            case 'idle':
                this.endAllActiveRuns('hangup', deferred);
                this.thinking = false;
                break;
            case 'error':
                // Fatal error: runs are dropped without run.end (contract v1 has no
                // 'error' run.end reason); the error/state deltas carry the failure.
                this.discardActiveRuns();
                this.thinking = false;
                break;
            default:
                break;
        }
    }
    endAllActiveRuns(reason, deferred) {
        let anyNonBackchannel = false;
        for (const run of [...this.runs.values()]) {
            if (!run.active)
                continue;
            run.active = false;
            run.audio = 'ended';
            run.provisional = false;
            this.touchRun(run);
            if (run.kind !== 'backchannel')
                anyNonBackchannel = true;
            deferred.push({ event: 'run.end', runId: run.runId, reason });
        }
        if (anyNonBackchannel)
            this.refreshThinkingAfterRunChange();
    }
    discardActiveRuns() {
        for (const run of this.runs.values()) {
            if (!run.active)
                continue;
            run.active = false;
            run.audio = 'ended';
            run.provisional = false;
        }
    }
    armListeningTimer() {
        this.clearListeningTimer();
        const handle = this.timers.setTimeout(() => {
            this.listeningTimer = null;
            if (this.disposed || !this.listening)
                return;
            this.listening = false;
            this.emitDelta(this.stateDelta(), 'state');
        }, this.listeningWatchdogMs);
        this.listeningTimer = handle ?? null;
    }
    clearListeningTimer() {
        if (this.listeningTimer === null)
            return;
        const handle = this.listeningTimer;
        this.listeningTimer = null;
        try {
            this.timers.clearTimeout(handle);
        }
        catch {
            /* ignore */
        }
    }
    syncThinkingWatchdog() {
        if (!this.thinking || this.toolActive > 0 || this.hasActiveNonBackchannelRun() || this.pendingTotal() > 0) {
            this.clearThinkingTimer();
            return;
        }
        if (this.thinkingTimer !== null)
            return;
        const handle = this.timers.setTimeout(() => {
            this.thinkingTimer = null;
            if (this.disposed)
                return;
            if (!this.thinking || this.toolActive > 0 || this.hasActiveNonBackchannelRun() || this.pendingTotal() > 0)
                return;
            this.thinking = false;
            this.emitDelta(this.stateDelta(), 'state');
        }, this.thinkingIdleMs);
        this.thinkingTimer = handle ?? null;
    }
    clearThinkingTimer() {
        if (this.thinkingTimer === null)
            return;
        const handle = this.thinkingTimer;
        this.thinkingTimer = null;
        try {
            this.timers.clearTimeout(handle);
        }
        catch {
            /* ignore */
        }
    }
    scheduleOfflineCommit() {
        this.clearOfflineTimer();
        const handle = this.timers.setTimeout(() => {
            this.offlineTimer = null;
            this.commitOffline();
        }, this.offlineMergeMs);
        this.offlineTimer = handle ?? null;
    }
    clearOfflineTimer() {
        if (this.offlineTimer === null)
            return;
        const handle = this.offlineTimer;
        this.offlineTimer = null;
        try {
            this.timers.clearTimeout(handle);
        }
        catch {
            /* ignore */
        }
    }
    commitOffline() {
        const pending = this.pendingOffline;
        this.pendingOffline = null;
        if (this.disposed || pending === null)
            return;
        if (pending.callEpoch !== this.callEpoch)
            return; // stale generation
        if (this.callState === 'offline')
            return;
        this.callState = 'offline';
        this.callId = pending.callId;
        this.recoverable = pending.recoverable;
        this.clearListening();
        const deferred = [];
        this.endAllActiveRuns('reconnect', deferred);
        this.thinking = false;
        this.syncThinkingWatchdog();
        this.emitDelta(this.stateDelta(), 'state');
        for (const delta of deferred)
            this.emitDelta(delta, 'run.end');
    }
    clearListening() {
        this.listening = false;
        this.clearListeningTimer();
    }
    buildEvent(type, at, phase, prevPhase, reason, delta) {
        return {
            v: VOICE_ACTIVITY_VERSION,
            seq: this.seq,
            at,
            type,
            phase,
            prevPhase,
            reason,
            since: this.since,
            callState: this.callState,
            callEpoch: this.callEpoch,
            callId: this.callId,
            recoverable: this.recoverable,
            standby: this.callState === 'paused',
            muted: this.muted,
            listening: this.listening,
            thinking: this.thinking,
            speaking: this.isSpeaking(),
            toolActive: this.toolActive,
            pending: { ...this.pending },
            run: this.currentRunView(),
            playback: this.playback !== null ? { ...this.playback } : null,
            lastError: this.lastError !== null ? { code: this.lastError.code } : null,
            delta,
        };
    }
    emitDelta(delta, reason) {
        if (this.disposed)
            return;
        const at = this.now();
        const prev = this.phase;
        const next = this.computePhase();
        if (next !== prev) {
            this.phase = next;
            this.since = at;
        }
        this.seq += 1;
        const event = this.buildEvent('delta', at, next, next !== prev ? prev : null, reason, delta);
        for (const listener of [...this.listeners]) {
            try {
                listener(event);
            }
            catch {
                /* read-only observers must never break the voice path */
            }
        }
    }
}
function normalizeRunEndReason(reason) {
    switch (reason) {
        case 'ended':
        case 'done':
        case 'interrupted':
        case 'audio-stop':
        case 'barge-in':
        case 'hangup':
        case 'reconnect':
            return reason;
        default:
            return 'ended';
    }
}
function normalizePlaybackState(state) {
    switch (state) {
        case 'host-sent':
        case 'played-run':
        case 'interrupted':
        case 'auto-completed':
            return state;
        default:
            return null;
    }
}
//# sourceMappingURL=voice-activity.js.map