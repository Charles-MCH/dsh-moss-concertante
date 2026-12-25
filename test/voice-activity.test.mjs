// Pure voice-activity tracker tests (contract v1): phase priority/watchdogs,
// backchannel, no-audio runs, scopeEnd, multi-run aggregation, callEpoch
// isolation, offline merge, tools/pending/mute, barge-in and playback.
// Uses a deterministic manual clock/timer adapter — no real time passes.
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  VoiceActivityTracker,
  deriveVoicePhase,
  VOICE_LISTENING_WATCHDOG_MS,
  VOICE_THINKING_IDLE_MS,
  VOICE_OFFLINE_MERGE_MS,
} = await import('../src/voice-activity.ts');

function createClock(start = 1000) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout(fn, delay) {
      nextId += 1;
      const id = nextId;
      timers.set(id, { at: now + Math.max(0, delay), order: id, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let dueId = null;
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (due === null || timer.at < due.at || (timer.at === due.at && timer.order < due.order)) {
            due = timer;
            dueId = id;
          }
        }
        if (due === null) break;
        timers.delete(dueId);
        now = Math.max(now, due.at);
        due.fn();
      }
      now = target;
    },
  };
  return clock;
}

function zeroPending(overrides = {}) {
  return { interactions: 0, approvals: 0, questions: 0, credentials: 0, ...overrides };
}

function sample(overrides = {}) {
  return {
    callState: 'attached',
    callEpoch: 1,
    callId: 'call-1',
    recoverable: false,
    muted: false,
    pending: zeroPending(),
    toolActive: 0,
    error: null,
    ...overrides,
  };
}

function makeTracker(trackerOptions = {}) {
  const clock = createClock(5000);
  const tracker = new VoiceActivityTracker({
    now: clock.now,
    timers: {
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
    },
    ...trackerOptions,
  });
  const events = [];
  const off = tracker.subscribe((event) => events.push(event));
  return { clock, tracker, events, off };
}

const deltas = (events) => events.map((event) => event.delta);
const lastEvent = (events) => events[events.length - 1];

test('deriveVoicePhase: error > reconnecting > connecting > listening > speaking > thinking > idle', () => {
  const all = { callState: 'attached', listening: true, speaking: true, thinking: true };
  assert.equal(deriveVoicePhase(all), 'listening');
  assert.equal(deriveVoicePhase({ ...all, listening: false }), 'speaking');
  assert.equal(deriveVoicePhase({ ...all, listening: false, speaking: false }), 'thinking');
  assert.equal(deriveVoicePhase({ ...all, listening: false, speaking: false, thinking: false }), 'idle');
  assert.equal(deriveVoicePhase({ ...all, callState: 'connecting' }), 'connecting');
  assert.equal(deriveVoicePhase({ ...all, callState: 'reconnecting' }), 'reconnecting');
  assert.equal(deriveVoicePhase({ ...all, callState: 'error' }), 'error');
  // offline has no phase of its own; paused is standby and adds no phase.
  assert.equal(deriveVoicePhase({ callState: 'offline', listening: true, speaking: true, thinking: true }), 'listening');
  assert.equal(deriveVoicePhase({ callState: 'offline', listening: false, speaking: false, thinking: false }), 'idle');
  assert.equal(deriveVoicePhase({ callState: 'paused', listening: false, speaking: false, thinking: false }), 'idle');
  // error outranks every other connection phase.
  assert.equal(deriveVoicePhase({ callState: 'error', listening: true, speaking: true, thinking: true }), 'error');
  assert.equal(deriveVoicePhase({ callState: 'reconnecting', listening: true, speaking: true, thinking: true }), 'reconnecting');
  assert.equal(deriveVoicePhase({ callState: 'connecting', listening: true, speaking: true, thinking: true }), 'connecting');
});

test('initial snapshot, state transitions and seq monotonicity; duplicate state notifications are deduped', () => {
  const { tracker, events, clock, off } = makeTracker();
  const initial = tracker.getSnapshot();
  assert.equal(initial.v, 1);
  assert.equal(initial.seq, 0);
  assert.equal(initial.type, 'snapshot');
  assert.equal(initial.phase, 'idle');
  assert.equal(initial.prevPhase, null);
  assert.equal(initial.reason, 'snapshot');
  assert.equal(initial.delta, null);
  assert.equal(initial.callState, 'idle');
  assert.equal(initial.callEpoch, 0);
  assert.equal(initial.callId, null);
  assert.equal(initial.recoverable, false);
  assert.equal(initial.standby, false);
  assert.equal(initial.muted, false);
  assert.equal(initial.listening, false);
  assert.equal(initial.thinking, false);
  assert.equal(initial.speaking, false);
  assert.equal(initial.toolActive, 0);
  assert.deepEqual(initial.pending, zeroPending());
  assert.equal(initial.run, null);
  assert.equal(initial.playback, null);
  assert.equal(initial.lastError, null);
  assert.equal(initial.at, 5000);
  assert.equal(initial.since, 5000);

  tracker.observeSample(sample());
  assert.equal(events.length, 1);
  const attach = events[0];
  assert.equal(attach.type, 'delta');
  assert.equal(attach.seq, 1);
  assert.equal(attach.at, 5000);
  assert.equal(attach.reason, 'state');
  assert.deepEqual(attach.delta, { event: 'state', callState: 'attached', callEpoch: 1, callId: 'call-1', recoverable: false });
  assert.equal(attach.callState, 'attached');
  assert.equal(attach.phase, 'idle');
  assert.equal(attach.prevPhase, null, 'phase stayed idle from idle');

  // Identical notifications emit nothing (mute/settings/task notifyState churn).
  tracker.observeSample(sample());
  tracker.observeSample(sample());
  assert.equal(events.length, 1);

  clock.advance(50);
  tracker.observeSpeechStarted();
  const started = events[1];
  assert.equal(started.seq, 2);
  assert.equal(started.at, 5050);
  assert.equal(started.phase, 'listening');
  assert.equal(started.prevPhase, 'idle');
  assert.equal(started.reason, 'input.speech.started');
  assert.deepEqual(started.delta, { event: 'input.speech.started' });
  assert.equal(started.listening, true);
  assert.equal(started.since, 5050);

  // seq strictly increments; snapshot carries the latest seq and full state.
  for (let i = 1; i < events.length; i += 1) assert.equal(events[i].seq, events[i - 1].seq + 1);
  const snap = tracker.getSnapshot();
  assert.equal(snap.seq, lastEvent(events).seq);
  assert.equal(snap.type, 'snapshot');
  assert.equal(snap.delta, null);
  assert.equal(snap.phase, 'listening');
  assert.equal(snap.listening, true);
  assert.equal(snap.since, 5050);
  assert.equal(snap.at, 5050 + 0);
  off();
  assert.equal(tracker.listenerCount(), 0);
});

test('listening watchdog: 15 s without a listening-clearing signal clears listening via an internal state delta', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStarted();
  assert.equal(tracker.getSnapshot().listening, true);
  clock.advance(VOICE_LISTENING_WATCHDOG_MS - 1);
  assert.equal(tracker.getSnapshot().listening, true);
  assert.equal(tracker.getSnapshot().phase, 'listening');
  clock.advance(1);
  const after = lastEvent(events);
  assert.equal(after.reason, 'state');
  assert.deepEqual(after.delta, { event: 'state', callState: 'attached', callEpoch: 1, callId: 'call-1', recoverable: false });
  assert.equal(after.phase, 'idle');
  assert.equal(after.prevPhase, 'listening');
  assert.equal(after.listening, false);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  // No second watchdog event.
  const count = events.length;
  clock.advance(60_000);
  assert.equal(events.length, count);

  // A repeated speech.started restarts the 15 s window.
  tracker.observeSpeechStarted();
  clock.advance(10_000);
  tracker.observeSpeechStarted();
  clock.advance(10_000);
  assert.equal(tracker.getSnapshot().listening, true, 'timer was restarted by the second started');
  clock.advance(5_000);
  assert.equal(tracker.getSnapshot().listening, false);

  // input.completed clears the listening timer (no 15 s watchdog later).
  tracker.observeSpeechStarted();
  clock.advance(3_000);
  tracker.observeInputCompleted('turn_committed', 'run-1');
  const atCompleted = events.length;
  assert.equal(tracker.getSnapshot().listening, false);
  assert.equal(tracker.getSnapshot().thinking, true);
  clock.advance(50_000);
  // The thinking idle watchdog fired at +10 s; the cleared listening watchdog
  // must NOT also fire later (only the one internal state delta exists).
  assert.equal(events.length - atCompleted, 1);
  assert.equal(lastEvent(events).phase, 'idle');
});

test('thinking idle watchdog (10 s) is suspended by pending interactions and active tool calls; active runs also suspend it', () => {
  const clock = createClock(10_000);
  const tracker = new VoiceActivityTracker({
    now: clock.now,
    timers: { setTimeout: (fn, ms) => clock.setTimeout(fn, ms), clearTimeout: (id) => clock.clearTimeout(id) },
  });
  const events = [];
  tracker.subscribe((event) => events.push(event));
  const emit = (overrides) => tracker.observeSample(sample(overrides));
  const stateEventsSince = (index) => events.slice(index).filter((event) => event.reason === 'state');

  emit({});
  tracker.observeSpeechStopped();
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().thinking, true);

  // pending suspends the watchdog
  clock.advance(2_000);
  emit({ pending: zeroPending({ interactions: 1, approvals: 1, questions: 0, credentials: 0 }) });
  assert.equal(deltas(events).some((delta) => delta.event === 'interaction'), true);
  clock.advance(20_000);
  assert.equal(tracker.getSnapshot().thinking, true, 'pending interactions suspend the thinking idle watchdog');
  const beforeClear = events.length;
  emit({ pending: zeroPending() });
  clock.advance(VOICE_THINKING_IDLE_MS - 1);
  assert.equal(tracker.getSnapshot().thinking, true);
  clock.advance(1);
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(stateEventsSince(beforeClear).length, 1);
  assert.equal(tracker.getSnapshot().pending.interactions, 0);

  // toolActive > 0 keeps thinking true and suspends the watchdog
  emit({ toolActive: 2 });
  assert.equal(tracker.getSnapshot().thinking, true);
  assert.equal(tracker.getSnapshot().toolActive, 2);
  assert.deepEqual(lastEvent(events).delta, { event: 'tool', active: 2 });
  clock.advance(30_000);
  assert.equal(tracker.getSnapshot().thinking, true);
  emit({ toolActive: 0 });
  assert.deepEqual(lastEvent(events).delta, { event: 'tool', active: 0 });
  clock.advance(VOICE_THINKING_IDLE_MS - 1);
  assert.equal(tracker.getSnapshot().thinking, true);
  clock.advance(1);
  assert.equal(tracker.getSnapshot().thinking, false);

  // An active pending run (response.created, no audio yet) keeps thinking and
  // disables the idle watchdog entirely until its true terminal.
  emit({});
  tracker.observeSpeechStopped();
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-wait', runIdSource: 'moss', turnId: 't1' });
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().run.audio, 'pending');
  clock.advance(120_000);
  assert.equal(tracker.getSnapshot().phase, 'thinking', 'an active run suspends the thinking idle watchdog');

  // True terminal of the no-audio run clears thinking immediately.
  tracker.observeRunEnd('r-wait', 'ended');
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.deepEqual(lastEvent(events).delta, { event: 'run.end', runId: 'r-wait', reason: 'ended' });
});

test('backchannel does not drive thinking or speaking, but still appears in run/delta events', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStarted();
  tracker.observeResponseCreated({ kind: 'backchannel', runId: 'bc-1', runIdSource: 'moss', turnId: 't1' });
  assert.equal(tracker.getSnapshot().listening, true, 'a backchannel response.created does not clear listening');
  assert.equal(tracker.getSnapshot().phase, 'listening');
  assert.equal(tracker.getSnapshot().run.kind, 'backchannel');
  assert.equal(tracker.getSnapshot().run.audio, 'pending');
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.equal(tracker.getSnapshot().speaking, false);

  tracker.observeSpeechStopped();
  // The stop itself sets thinking (user finished); end it by consuming the
  // backchannel? No: test the backchannel's own effect on a clean idle state.
  const t2 = makeTracker();
  t2.tracker.observeSample(sample());
  t2.tracker.observeResponseCreated({ kind: 'backchannel', runId: 'bc-2', runIdSource: 'moss', turnId: 't2' });
  assert.equal(t2.tracker.getSnapshot().phase, 'idle');
  assert.equal(t2.tracker.getSnapshot().thinking, false);
  t2.tracker.observeAudioChunk({ runId: 'bc-2', turnId: 't2', last: false, scopeEnd: false });
  assert.equal(t2.tracker.getSnapshot().phase, 'idle', 'backchannel audio must not drive speaking');
  assert.equal(t2.tracker.getSnapshot().speaking, false);
  assert.equal(t2.tracker.getSnapshot().thinking, false);
  assert.equal(t2.tracker.getSnapshot().run.audio, 'streaming');
  assert.deepEqual(t2.events.slice(-2).map((event) => event.delta.event), ['audio.started', 'playback']);
  t2.tracker.observeAudioChunk({ runId: 'bc-2', turnId: 't2', last: false, scopeEnd: true });
  assert.equal(t2.tracker.getSnapshot().run.audio, 'scopeEnded');
  assert.equal(t2.tracker.getSnapshot().phase, 'idle');
  assert.deepEqual(lastEvent(t2.events).delta, { event: 'audio.scopeEnd', runId: 'bc-2' });
  t2.tracker.observeRunEnd('bc-2', 'done');
  assert.equal(t2.tracker.getSnapshot().phase, 'idle');
  assert.deepEqual(lastEvent(t2.events).delta, { event: 'run.end', runId: 'bc-2', reason: 'done' });
  assert.ok(events.length > 0);
});

test('a no-audio run must leave thinking at its true terminal (response.created speech -> run.end)', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-empty', runIdSource: 'moss', turnId: 't1' });
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().thinking, true);
  assert.equal(tracker.getSnapshot().run.audio, 'pending');
  assert.deepEqual(lastEvent(events).delta, {
    event: 'response.created', kind: 'speech', runId: 'r-empty', runIdSource: 'moss', turnId: 't1',
  });

  tracker.observeRunEnd('r-empty', 'ended');
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.equal(tracker.getSnapshot().speaking, false);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().run.runId, 'r-empty');
  assert.equal(tracker.getSnapshot().run.audio, 'ended');
  const ended = lastEvent(events);
  assert.equal(ended.reason, 'run.end');
  assert.equal(ended.prevPhase, 'thinking');
  assert.deepEqual(ended.delta, { event: 'run.end', runId: 'r-empty', reason: 'ended' });
  // Duplicate terminal: no extra event.
  const count = events.length;
  tracker.observeRunEnd('r-empty', 'ended');
  assert.equal(events.length, count);
});

test('scopeEnd is not a terminal: speaking stays true through audio.scopeEnd and only the true terminal leaves it', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStopped();
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-scope', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r-scope', turnId: 't1', last: false, scopeEnd: false });
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().speaking, true);
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.deepEqual(events[events.length - 2].delta, { event: 'audio.started', runId: 'r-scope', turnId: 't1' });
  assert.deepEqual(lastEvent(events).delta, { event: 'playback', runId: 'r-scope', state: 'host-sent' });

  tracker.observeAudioChunk({ runId: 'r-scope', turnId: 't1', last: false, scopeEnd: true });
  assert.deepEqual(lastEvent(events).delta, { event: 'audio.scopeEnd', runId: 'r-scope' });
  assert.equal(tracker.getSnapshot().speaking, true);
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().run.audio, 'scopeEnded');
  clock.advance(60_000);
  assert.equal(tracker.getSnapshot().phase, 'speaking', 'scopeEnd + time does not end the run');
  assert.equal(tracker.getSnapshot().run.audio, 'scopeEnded');

  tracker.observeRunEnd('r-scope', 'done');
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().speaking, false);
  assert.equal(tracker.getSnapshot().run.audio, 'ended');
  assert.equal(lastEvent(events).reason, 'run.end');

  // Single-chunk scope: one flushed chunk carrying scopeEnd publishes started,
  // playback(host-sent) and scopeEnd, and enters speaking before the terminal.
  const t2 = makeTracker();
  t2.tracker.observeSample(sample());
  t2.tracker.observeResponseCreated({ kind: 'speech', runId: 'r-one', runIdSource: 'moss', turnId: 't1' });
  t2.tracker.observeAudioChunk({ runId: 'r-one', turnId: 't1', last: false, scopeEnd: true });
  assert.deepEqual(t2.events.slice(-3).map((event) => event.delta.event), ['audio.started', 'playback', 'audio.scopeEnd']);
  assert.equal(t2.tracker.getSnapshot().phase, 'speaking');
  assert.equal(t2.tracker.getSnapshot().run.audio, 'scopeEnded');
});

test('multiple runs aggregate: speaking while any non-backchannel run streams; thinking while another run awaits audio', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1' });
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r2', runIdSource: 'moss', turnId: 't2' });
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().run.runId, 'r2', 'run exposes the most recently touched active run');

  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', last: false, scopeEnd: false });
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().speaking, true);
  assert.equal(tracker.getSnapshot().run.runId, 'r1');

  // r1 ends while r2 is still an active (no-audio) run -> thinking, not idle.
  tracker.observeRunEnd('r1', 'done');
  assert.equal(tracker.getSnapshot().speaking, false);
  assert.equal(tracker.getSnapshot().thinking, true);
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().run.runId, 'r2');
  assert.equal(tracker.getSnapshot().run.audio, 'pending');
  assert.equal(lastEvent(events).prevPhase, 'speaking');

  tracker.observeAudioChunk({ runId: 'r2', turnId: 't2', last: false, scopeEnd: false });
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  tracker.observeRunEnd('r2', 'ended');
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().thinking, false);

  // Two speaking runs: ending only one keeps speaking true for the other.
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r3', runIdSource: 'moss', turnId: 't3' });
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r4', runIdSource: 'moss', turnId: 't4' });
  tracker.observeAudioChunk({ runId: 'r3', turnId: 't3', last: false, scopeEnd: false });
  tracker.observeAudioChunk({ runId: 'r4', turnId: 't4', last: false, scopeEnd: false });
  tracker.observeRunEnd('r3', 'ended');
  assert.equal(tracker.getSnapshot().speaking, true);
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().run.runId, 'r4');
  tracker.observeRunEnd('r4', 'ended');
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().speaking, false);
});

test('callEpoch isolation: a new epoch drops old runs without run.end, clears flags/playback/error and never resets seq', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample({ error: { code: 'old-err', recoverable: true } }));
  tracker.observeSpeechStarted();
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-old', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r-old', turnId: 't1', last: false, scopeEnd: false });
  tracker.observePlayback('r-old', 'played-run');
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  const before = tracker.getSnapshot();
  const eventsBefore = events.length;

  clock.advance(100);
  tracker.observeSample(sample({ callState: 'connecting', callEpoch: 2, callId: 'call-2' }));
  const newEvents = events.slice(eventsBefore);
  assert.equal(newEvents.length, 1);
  const state = newEvents[0];
  assert.deepEqual(state.delta, { event: 'state', callState: 'connecting', callEpoch: 2, callId: 'call-2', recoverable: false });
  assert.equal(state.phase, 'connecting');
  assert.equal(state.prevPhase, 'speaking');
  assert.equal(state.seq, before.seq + 1, 'seq keeps counting across calls');
  assert.equal(state.since, 5100);
  const snap = tracker.getSnapshot();
  assert.equal(snap.callEpoch, 2);
  assert.equal(snap.callId, 'call-2');
  assert.equal(snap.run, null, 'old-epoch runs are isolated/dropped');
  assert.equal(snap.playback, null);
  assert.equal(snap.lastError, null, 'lastError follows the new sample (null)');
  assert.equal(snap.speaking, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.listening, false);
  assert.equal(snap.phase, 'connecting');
  assert.equal(snap.since, 5100);
  assert.ok(snap.seq > before.seq);
  // The old epoch's 15 s listening watchdog must have been cleared by the epoch change.
  const afterEpoch = events.length;
  clock.advance(30_000);
  assert.equal(events.length, afterEpoch);

  // Reusing the same runId in the new epoch starts fresh (not ended/streaming).
  tracker.observeSample(sample({ callState: 'attached', callEpoch: 2, callId: 'call-2' }));
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-old', runIdSource: 'moss', turnId: 't2' });
  assert.equal(tracker.getSnapshot().run.runId, 'r-old');
  assert.equal(tracker.getSnapshot().run.audio, 'pending');
  assert.equal(tracker.getSnapshot().run.turnId, 't2');
  assert.equal(tracker.getSnapshot().thinking, true);
});

test('offline merge window (300 ms): a newer state discards offline; a surviving offline commits and ends runs', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStarted();
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-off', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r-off', turnId: 't1', last: false, scopeEnd: false });
  const before = events.length;

  tracker.observeSample(sample({ callState: 'offline' }));
  assert.equal(events.length, before, 'offline is never emitted immediately');
  assert.equal(tracker.getSnapshot().callState, 'attached');
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  clock.advance(VOICE_OFFLINE_MERGE_MS - 1);
  assert.equal(tracker.getSnapshot().callState, 'attached');
  assert.equal(events.length, before);

  // A newer state inside the window discards offline: no offline event ever.
  tracker.observeSample(sample({ callState: 'attached' }));
  clock.advance(1_000);
  assert.equal(events.length, before, 'discarded offline produced no event at all');
  assert.equal(tracker.getSnapshot().callState, 'attached');

  // Now offline survives the full window.
  tracker.observeSample(sample({ callState: 'offline' }));
  clock.advance(VOICE_OFFLINE_MERGE_MS - 1);
  assert.equal(events.length, before);
  clock.advance(1);
  const committed = events.slice(before);
  assert.equal(committed[0].reason, 'state');
  assert.deepEqual(committed[0].delta, { event: 'state', callState: 'offline', callEpoch: 1, callId: 'call-1', recoverable: false });
  assert.equal(committed[0].phase, 'idle');
  assert.equal(committed[0].prevPhase, 'speaking');
  assert.equal(committed[0].listening, false);
  assert.equal(committed[0].speaking, false);
  assert.equal(committed[0].thinking, false);
  assert.deepEqual(committed[1].delta, { event: 'run.end', runId: 'r-off', reason: 'reconnect' });
  assert.equal(committed.length, 2);
  assert.equal(tracker.getSnapshot().callState, 'offline');
  assert.equal(tracker.getSnapshot().phase, 'idle');

  // offline followed by a fatal error inside the window: no offline flash.
  const t2 = makeTracker();
  t2.tracker.observeSample(sample());
  t2.tracker.observeSpeechStarted();
  const mark = t2.events.length;
  t2.tracker.observeSample(sample({ callState: 'offline' }));
  t2.clock.advance(100);
  t2.tracker.observeSample(sample({ callState: 'error', error: { code: 'auth_failed', recoverable: false } }));
  t2.clock.advance(1_000);
  const after = t2.events.slice(mark);
  assert.equal(after.some((event) => event.callState === 'offline'), false, 'offline before error was never published');
  assert.equal(after.some((event) => event.callState === 'error'), true);
  assert.equal(t2.tracker.getSnapshot().callState, 'error');
  assert.equal(t2.tracker.getSnapshot().phase, 'error');
  assert.equal(t2.tracker.getSnapshot().listening, false, 'leaving attached clears listening');
  assert.deepEqual(t2.events.filter((event) => event.delta.event === 'error').at(-1).delta, {
    event: 'error', code: 'auth_failed', recoverable: false,
  });
});

test('tool/pending/mute: orthogonal counters, dedupe, mute never affects listening, pending suspends the idle watchdog', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStopped();
  assert.equal(tracker.getSnapshot().phase, 'thinking');

  tracker.observeSample(sample({ pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 0 }) }));
  assert.deepEqual(lastEvent(events).delta, { event: 'interaction', pending: zeroPending({ interactions: 2, approvals: 1, questions: 1 }) });
  assert.equal(tracker.getSnapshot().pending.interactions, 2);
  tracker.observeSample(sample({ pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 2 }) }));
  assert.equal(tracker.getSnapshot().pending.credentials, 2);
  assert.deepEqual(lastEvent(events).delta, { event: 'interaction', pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 2 }) });

  tracker.observeSample(sample({ muted: true, pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 2 }) }));
  assert.deepEqual(lastEvent(events).delta, { event: 'mute', muted: true });
  assert.equal(tracker.getSnapshot().muted, true);
  assert.equal(tracker.getSnapshot().phase, 'thinking', 'mute does not change phase');

  tracker.observeSample(sample({
    muted: true, pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 2 }), toolActive: 3,
  }));
  assert.deepEqual(lastEvent(events).delta, { event: 'tool', active: 3 });
  assert.equal(tracker.getSnapshot().toolActive, 3);
  assert.equal(tracker.getSnapshot().thinking, true);
  // Exact duplicate sample: no event.
  const count = events.length;
  tracker.observeSample(sample({
    muted: true, pending: zeroPending({ interactions: 2, approvals: 1, questions: 1, credentials: 2 }), toolActive: 3,
  }));
  assert.equal(events.length, count);

  // Mute (either way) never affects listening.
  tracker.observeSample(sample({ muted: true, pending: zeroPending(), toolActive: 0 }));
  tracker.observeSpeechStarted();
  assert.equal(tracker.getSnapshot().listening, true);
  tracker.observeSample(sample({ muted: false }));
  assert.equal(tracker.getSnapshot().listening, true);
  assert.equal(tracker.getSnapshot().muted, false);
  assert.equal(tracker.getSnapshot().phase, 'listening');

  // With thinking set again, pending credentials suspend the 10 s idle watchdog.
  tracker.observeSpeechStopped();
  const mark = events.length;
  tracker.observeSample(sample({ pending: zeroPending({ interactions: 0, approvals: 0, questions: 0, credentials: 1 }) }));
  clock.advance(30_000);
  assert.equal(tracker.getSnapshot().thinking, true);
  tracker.observeSample(sample({ pending: zeroPending() }));
  clock.advance(VOICE_THINKING_IDLE_MS);
  assert.equal(tracker.getSnapshot().thinking, false);
  assert.equal(events.slice(mark).filter((event) => event.reason === 'state').length, 1);
});

test('barge-in: local emits barge-in(local) + run.end(barge-in); moss emits barge-in(moss) + run.end(interrupted); null runId ends all active runs', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', last: false, scopeEnd: false });
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  const mark = events.length;
  tracker.observeBargeIn('local', 'r1');
  let added = events.slice(mark);
  assert.deepEqual(added.map((event) => event.delta), [
    { event: 'barge-in', source: 'local', runId: 'r1' },
    { event: 'run.end', runId: 'r1', reason: 'barge-in' },
  ]);
  assert.equal(added[0].reason, 'barge-in');
  assert.equal(added[1].reason, 'run.end');
  assert.equal(added[0].phase, 'idle');
  assert.equal(added[0].prevPhase, 'speaking');
  assert.equal(added[0].speaking, false, 'barge-in event already reflects the terminated run');
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().run.audio, 'ended');

  // A trailing last:true carrier flushed after the barge-in must not reopen speaking.
  const afterBargeIn = events.length;
  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', last: true, scopeEnd: false });
  assert.equal(events.length, afterBargeIn);
  assert.equal(tracker.getSnapshot().phase, 'idle');

  tracker.observeResponseCreated({ kind: 'speech', runId: 'r2', runIdSource: 'moss', turnId: 't2' });
  tracker.observeAudioChunk({ runId: 'r2', turnId: 't2', last: false, scopeEnd: false });
  const mark2 = events.length;
  tracker.observeBargeIn('moss', 'r2');
  added = events.slice(mark2);
  assert.deepEqual(added.map((event) => event.delta), [
    { event: 'barge-in', source: 'moss', runId: 'r2' },
    { event: 'run.end', runId: 'r2', reason: 'interrupted' },
  ]);
  assert.equal(tracker.getSnapshot().phase, 'idle');

  // null runId: every active run is ended (local -> barge-in reason).
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r3', runIdSource: 'moss', turnId: 't3' });
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r4', runIdSource: 'moss', turnId: 't4' });
  const mark3 = events.length;
  tracker.observeBargeIn('local', null);
  added = events.slice(mark3);
  assert.deepEqual(added.map((event) => event.delta), [
    { event: 'barge-in', source: 'local', runId: null },
    { event: 'run.end', runId: 'r3', reason: 'barge-in' },
    { event: 'run.end', runId: 'r4', reason: 'barge-in' },
  ]);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().thinking, false);
});

test('input.completed / error deltas carry only content-free machine fields; error code clears without an event', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStarted();
  tracker.observeInputCompleted('turn_committed', 'run-7');
  const completed = lastEvent(events);
  assert.deepEqual(completed.delta, { event: 'input.completed', outcome: 'turn_committed', runId: 'run-7' });
  assert.equal(completed.reason, 'input.completed');
  assert.equal(completed.listening, false);
  assert.equal(completed.thinking, true);
  assert.equal(completed.prevPhase, 'listening');

  tracker.observeError('network_error', true);
  const err = lastEvent(events);
  assert.deepEqual(err.delta, { event: 'error', code: 'network_error', recoverable: true });
  assert.equal(err.reason, 'error');
  assert.deepEqual(tracker.getSnapshot().lastError, { code: 'network_error' });
  assert.deepEqual(Object.keys(tracker.getSnapshot().lastError), ['code']);
  const countAfterError = events.length;
  // Identical error again: deduped. Clearing via a sample: no error delta.
  tracker.observeError('network_error', true);
  assert.equal(events.length, countAfterError);
  tracker.observeSample(sample({ error: null }));
  assert.equal(events.length, countAfterError);
  assert.equal(tracker.getSnapshot().lastError, null);
  // A new code / recoverability change is a new error event.
  tracker.observeSample(sample({ error: { code: 'auth', recoverable: false } }));
  assert.deepEqual(lastEvent(events).delta, { event: 'error', code: 'auth', recoverable: false });
  assert.deepEqual(tracker.getSnapshot().lastError, { code: 'auth' });
  // Recoverable error inside a sample does not change callState/phase.
  tracker.observeSample(sample({ error: { code: 'soft', recoverable: true } }));
  assert.equal(tracker.getSnapshot().callState, 'attached');
  assert.equal(tracker.getSnapshot().lastError.code, 'soft');
  assert.equal(tracker.getSnapshot().phase, 'thinking');
});

test('playback: host-sent on flushed audio, played-run / interrupted from real receipts, auto-completed is marked auto', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-pb', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r-pb', turnId: 't1', last: false, scopeEnd: false });
  assert.deepEqual(tracker.getSnapshot().playback, { runId: 'r-pb', state: 'host-sent', at: 5000 });
  assert.deepEqual(lastEvent(events).delta, { event: 'playback', runId: 'r-pb', state: 'host-sent' });

  clock.advance(10);
  tracker.observePlayback('r-pb', 'played-run');
  assert.deepEqual(lastEvent(events).delta, { event: 'playback', runId: 'r-pb', state: 'played-run' });
  assert.deepEqual(tracker.getSnapshot().playback, { runId: 'r-pb', state: 'played-run', at: 5010 });
  // Playback receipts never alter the phase or end the run.
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().run.audio, 'streaming');

  clock.advance(10);
  tracker.observePlayback('r-pb', 'auto-completed');
  assert.equal(tracker.getSnapshot().playback.state, 'auto-completed', 'Host fallback is explicitly auto, not a real playback');
  assert.deepEqual(lastEvent(events).delta, { event: 'playback', runId: 'r-pb', state: 'auto-completed' });

  clock.advance(10);
  tracker.observePlayback('r-pb', 'interrupted');
  assert.equal(tracker.getSnapshot().playback.state, 'interrupted');
  assert.equal(tracker.getSnapshot().playback.at, 5030);
  assert.equal(tracker.getSnapshot().phase, 'speaking', 'a playback receipt is not a run terminal');
  assert.equal(events.filter((event) => event.delta.event === 'playback').length, 4);
});

test('terminal carrier after run end is ignored; a non-terminal continuation chunk reopens the run (manager semantics)', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-re', runIdSource: 'moss', turnId: 't1' });
  tracker.observeAudioChunk({ runId: 'r-re', turnId: 't1', last: false, scopeEnd: false });
  tracker.observeRunEnd('r-re', 'ended');
  assert.equal(tracker.getSnapshot().phase, 'idle');
  const count = events.length;
  tracker.observeAudioChunk({ runId: 'r-re', turnId: 't1', last: true, scopeEnd: false });
  assert.equal(events.length, count);
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().run.audio, 'ended');

  clock.advance(10);
  tracker.observeAudioChunk({ runId: 'r-re', turnId: 't1', last: false, scopeEnd: false });
  assert.equal(tracker.getSnapshot().phase, 'speaking');
  assert.equal(tracker.getSnapshot().run.audio, 'streaming');
  assert.deepEqual(events.slice(count).map((event) => event.delta.event), ['audio.started', 'playback']);
});

test('dispose clears listeners and timers; late calls are ignored; snapshot stays readable', () => {
  const { tracker, events, clock } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStopped();
  assert.equal(tracker.listenerCount(), 1);
  const count = events.length;
  tracker.dispose();
  assert.equal(tracker.listenerCount(), 0);
  clock.advance(60_000);
  assert.equal(events.length, count);
  tracker.observeSpeechStarted();
  tracker.observeRunEnd('r-x', 'ended');
  assert.equal(events.length, count);
  const snap = tracker.getSnapshot();
  assert.equal(snap.type, 'snapshot');
  assert.equal(snap.v, 1);
  assert.equal(tracker.subscribe(() => {}) instanceof Function, true);
  assert.equal(tracker.listenerCount(), 0, 'subscribe after dispose is a no-op');
});

test('M1: a ghost run terminal / upstream barge-in does not clear thinking while another run still awaits audio', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStopped();
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1' });
  assert.equal(tracker.getSnapshot().phase, 'thinking');
  assert.equal(tracker.getSnapshot().run.audio, 'pending');

  // Terminal for an unknown run: recorded as ended, but the still-pending r1
  // keeps thinking and the phase.
  tracker.observeRunEnd('ghost', 'ended');
  let snap = tracker.getSnapshot();
  assert.equal(snap.thinking, true);
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'pending');

  // Upstream barge-in for another unknown run: same aggregate outcome.
  const mark = events.length;
  tracker.observeBargeIn('moss', 'ghost-2');
  snap = tracker.getSnapshot();
  assert.equal(snap.thinking, true);
  assert.equal(snap.phase, 'thinking');
  assert.equal(snap.run.runId, 'r1');
  assert.equal(snap.run.audio, 'pending');
  assert.deepEqual(events.slice(mark).map((event) => event.delta), [
    { event: 'barge-in', source: 'moss', runId: 'ghost-2' },
    { event: 'run.end', runId: 'ghost-2', reason: 'interrupted' },
  ]);

  // The real run's own terminal still exits thinking normally.
  tracker.observeRunEnd('r1', 'ended');
  snap = tracker.getSnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.phase, 'idle');
});

test('M2: signals tagged with a stale callEpoch are ignored (no delta, no run, snapshot stays idle); unknown-run last:true never creates an active run', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample({ callEpoch: 1 }));
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1', callEpoch: 1 });
  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', callEpoch: 1 });
  assert.equal(tracker.getSnapshot().phase, 'speaking');

  tracker.observeSample(sample({ callEpoch: 2, callId: 'call-2' }));
  assert.equal(tracker.getSnapshot().phase, 'idle');
  assert.equal(tracker.getSnapshot().run, null);
  const idleSeq = tracker.getSnapshot().seq;
  const idleEvents = events.length;

  // Every run/speech-level signal of the old generation is ignored.
  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', last: true, callEpoch: 1 });
  tracker.observeAudioChunk({ runId: 'r1', turnId: 't1', callEpoch: 1 });
  tracker.observeAudioChunk({ runId: 'r-unknown', turnId: 't1', last: true, callEpoch: 1 });
  tracker.observeResponseCreated({ kind: 'speech', runId: 'r-old', runIdSource: 'moss', turnId: 't1', callEpoch: 1 });
  tracker.observeResponseCreated({
    kind: 'speech', runId: 'local-run-9', runIdSource: 'local', turnId: 't1', provisional: true, callEpoch: 1,
  });
  tracker.observeSpeechStarted(1);
  tracker.observeSpeechStopped(1);
  tracker.observeInputCompleted('turn_committed', 'r1', 1);
  tracker.observeRunEnd('r1', 'ended', 1);
  tracker.observeBargeIn('moss', 'r1', 1);
  tracker.observeBargeIn('local', null, 1);
  tracker.observeRunEnd('ghost', 'ended', 1);
  tracker.observeEndActiveRuns('hangup', 1);
  tracker.observePlayback('r1', 'played-run', 1);

  let snap = tracker.getSnapshot();
  assert.equal(events.length, idleEvents, 'stale-epoch signals publish no delta');
  assert.equal(snap.seq, idleSeq);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.callEpoch, 2);
  assert.equal(snap.run, null);
  assert.equal(snap.playback, null);
  assert.equal(snap.listening, false);
  assert.equal(snap.thinking, false);
  assert.equal(snap.speaking, false);

  // Current-epoch signals still work.
  tracker.observeAudioChunk({ runId: 'r-new', turnId: 't2', callEpoch: 2 });
  snap = tracker.getSnapshot();
  assert.equal(snap.phase, 'speaking');
  assert.equal(snap.run.runId, 'r-new');
  assert.equal(snap.callEpoch, 2);

  // Even in the CURRENT epoch, a terminal carrier for an unknown run must not
  // fabricate a speaking run out of thin air.
  const t = makeTracker();
  t.tracker.observeSample(sample());
  const before = t.events.length;
  t.tracker.observeAudioChunk({ runId: 'never-seen', turnId: 't1', last: true });
  assert.equal(t.events.length, before, 'unknown-run last:true produces no delta');
  assert.equal(t.tracker.getSnapshot().phase, 'idle');
  assert.equal(t.tracker.getSnapshot().speaking, false);
  assert.equal(t.tracker.getSnapshot().run, null);
  assert.equal(t.tracker.runs.size, 0, 'no run record was created');
});

test('M3: a provisional local run pre-allocated by an id-less response.created is re-keyed (or dropped) when the real run id arrives', () => {
  // (1) audio carries an explicit run id that differs from the pre-allocation.
  const a = makeTracker();
  a.tracker.observeSample(sample());
  a.tracker.observeResponseCreated({
    kind: 'speech', runId: 'local-run-1', runIdSource: 'local', turnId: 't1', provisional: true,
  });
  assert.equal(a.tracker.getSnapshot().run.runId, 'local-run-1');
  assert.equal(a.tracker.getSnapshot().run.audio, 'pending');
  a.tracker.observeAudioChunk({ runId: 'r-explicit', turnId: 't1' });
  let snap = a.tracker.getSnapshot();
  assert.equal(snap.run.runId, 'r-explicit');
  assert.equal(snap.run.kind, 'speech', 'the real run keeps the pre-allocated kind/turn');
  assert.equal(snap.run.turnId, 't1');
  assert.equal(snap.run.audio, 'streaming');
  assert.equal(snap.speaking, true);
  assert.deepEqual(a.events.at(-2).delta, { event: 'audio.started', runId: 'r-explicit', turnId: 't1' });
  assert.equal(a.tracker.runs.has('local-run-1'), false, 'the placeholder is gone');
  a.tracker.observeRunEnd('r-explicit', 'ended');
  snap = a.tracker.getSnapshot();
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.thinking, false);
  assert.equal([...a.tracker.runs.values()].some((run) => run.active), false, 'no active ghost remains');

  // (2) the real run id already exists (audio inherited lastAudio.runId): the
  // provisional placeholder of the same turn is dropped.
  const b = makeTracker();
  b.tracker.observeSample(sample());
  b.tracker.observeResponseCreated({ kind: 'speech', runId: 'r1', runIdSource: 'moss', turnId: 't1' });
  b.tracker.observeAudioChunk({ runId: 'r1', turnId: 't1' });
  assert.equal(b.tracker.getSnapshot().phase, 'speaking');
  b.tracker.observeResponseCreated({
    kind: 'speech', runId: 'local-run-1', runIdSource: 'local', turnId: 't2', provisional: true,
  });
  b.tracker.observeAudioChunk({ runId: 'r1', turnId: 't2' });
  assert.equal(b.tracker.runs.has('local-run-1'), false, 'placeholder dropped when the real run already exists');
  assert.equal(b.tracker.getSnapshot().run.runId, 'r1');
  b.tracker.observeRunEnd('r1', 'ended');
  snap = b.tracker.getSnapshot();
  assert.equal(snap.thinking, false);
  assert.equal(snap.phase, 'idle');
  assert.equal([...b.tracker.runs.values()].some((run) => run.active), false);

  // (3) terminal-only real id (no audio): the placeholder is settled by run.end.
  const c = makeTracker();
  c.tracker.observeSample(sample());
  c.tracker.observeResponseCreated({
    kind: 'speech', runId: 'local-run-7', runIdSource: 'local', turnId: 't7', provisional: true,
  });
  c.tracker.observeRunEnd('r-direct', 'done', undefined, 't7');
  snap = c.tracker.getSnapshot();
  assert.equal(snap.run.runId, 'r-direct');
  assert.equal(snap.run.audio, 'ended');
  assert.equal(snap.phase, 'idle');
  assert.equal(c.tracker.runs.has('local-run-7'), false);
  assert.equal([...c.tracker.runs.values()].some((run) => run.active), false);
});

test('L2: input.completed.outcome is normalised to a bounded machine-code allowlist; anything else becomes unknown', () => {
  const { tracker, events } = makeTracker();
  tracker.observeSample(sample());
  tracker.observeSpeechStarted();
  tracker.observeInputCompleted('turn_committed', 'run-7');
  assert.deepEqual(lastEvent(events).delta, { event: 'input.completed', outcome: 'turn_committed', runId: 'run-7' });

  tracker.observeInputCompleted('ok_code:1.2-3_x', 'run-7');
  assert.equal(lastEvent(events).delta.outcome, 'ok_code:1.2-3_x');

  const rejected = [
    'User said: my secret sentence!',
    'UPPERCASE',
    'with space',
    'turn\ncommitted',
    'é',
    'a'.repeat(65),
  ];
  for (const raw of rejected) {
    tracker.observeInputCompleted(raw, 'run-7');
    assert.equal(lastEvent(events).delta.outcome, 'unknown', `outcome ${JSON.stringify(raw)} must normalise to unknown`);
  }

  tracker.observeInputCompleted(null, 'run-7');
  assert.equal(lastEvent(events).delta.outcome, null, 'absent outcome stays null');
});
