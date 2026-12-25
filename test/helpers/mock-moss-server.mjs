// Local mock of the MOSS realtime upstream, mirroring the observed upstream
// behaviour. Used by test/moss-connection.test.mjs with a real
// `ws` client over a random port (port: 0).
//
// Usage:
//   import { startMockMoss } from './helpers/mock-moss-server.mjs';
//   const mock = await startMockMoss({ port: 0 });
//   // mock.url -> ws://127.0.0.1:<port>/v1/realtime
//   // mock.state.upgrades / connections / events ; mock.received(action) / mock.sent(action)
//   // mock.injectDelegation(), injectFunctionCall(), injectAudio(), injectFrame(), ...
//   // mock.queueAppendBehavior(), expireSession(), dropActive(), setDelay(), ...
//   await mock.close();
//
// Faithful details:
//  - attach_session: only action/session_id/memory_scope/delegation allowed; a
//    `user` field in the body (or any extra field) -> error invalid_public_request
//    followed by WS close 1008 "Invalid attach request".
//  - unknown/random session_id (or null) -> allocates a session id via
//    session_attached (never an error). Re-attach with a known id -> same id,
//    and (like P7) an unsolicited session.updated {error:"",tools:[]}.
//  - session.update: only persona/instructions/tools/scenario/reply_language/
//    idle_timeout_s/wake_policy; instructions > 16000 Unicode chars or tools >
//    128 or unknown fields -> error invalid_public_request. wake_policy
//    {type:'speech'} emits session.paused then session.updated; updating while
//    paused emits session.resumed first.
//  - media.configure -> media.configured (echoes requested output sample rate).
//  - media.output.configure (probe P15): flat {speed, volume_db, delivery_lead_ms}
//    with closed ranges speed 0.5..1.5, volume_db -20..16, delivery_lead_ms
//    300..10000 (fractions allowed); at least one known field, unknown fields
//    or any out-of-range value -> invalid_public_request. Success replies
//    `media.output.configured` with the CUMULATIVE effective values (all three).
//    Fresh-session defaults {speed:1, volume_db:0, delivery_lead_ms:2000}.
//  - append: 1..2000 Unicode chars, empty -> invalid_content, >2000 ->
//    content_too_long, terminal delegation -> delegation_terminal, same event_id
//    resent -> acked again. Behaviour (ack/drop/reject/delay) is configurable.
//  - WS protocol Ping every `pingIntervalMs` (default 100ms, accelerated): after
//    `parkAfterMissedPings` (default 2) unanswered pings the server closes with
//    1001 "parked" (P8).
//  - session.close -> session.closed {session_id, usage}.
//  - change_voice: voice in availableVoices -> voice_changed; else error
//    voice_unavailable. Probe P13: the real service echoes the requested id as
//    `voice_changed {name: <id>}` (voiceSuccessEcho:'name', the default here);
//    `voiceSuccessEcho:'voice_name'` keeps the older mock shape and 'none'
//    sends a bare ack.
//  - append WITHOUT a delegation_id (missing, null or ''): probe P13b — the
//    real service accepts thinking/commentary append unbound, acks with
//    `delegation_id:null` and (for commentary) starts a spoken response. Such
//    frames never consume queueAppendBehavior (those belong to delegation frames).
//  - unknown actions -> error invalid_public_request (P9 baseline).
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

const WS_OPEN = WebSocket.OPEN;
const WS_CONNECTING = WebSocket.CONNECTING;

const DEFAULT_DELAYS = {
  sessionAttached: 0,
  sessionUpdated: 0,
  mediaConfigured: 0,
  mediaOutput: 0,
  sessionClosed: 0,
  appendAck: 0,
  itemCreated: 0,
  voice: 0,
  delegationCancel: 0,
};

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function unicodeLength(s) {
  return Array.from(s).length;
}

function defaultErrorMessage(code) {
  if (code === 'invalid_public_request') return 'invalid or unsupported request';
  if (code === 'voice_unavailable') return '音色不可用或无权访问';
  return 'request could not be accepted';
}

/**
 * @param {object} [options]
 * @returns {Promise<object>} mock controller
 */
export async function startMockMoss(options = {}) {
  const settings = {
    sessionId: options.sessionId ?? 'sess-mock-0001',
    actualModelId: options.actualModelId ?? 'moss-live-1.1-mock',
    apiKey: options.apiKey ?? null,
    rateLimitFirstN: options.rateLimitFirstN ?? 0,
    rejectAttach: options.rejectAttach ?? null,
    pingIntervalMs: options.pingIntervalMs ?? 100,
    parkOnMissingPong: options.parkOnMissingPong ?? true,
    parkAfterMissedPings: options.parkAfterMissedPings ?? 2,
    parkDelayMs: options.parkDelayMs ?? 5,
    pongEnabled: options.pongEnabled ?? true,
    dropNextPongs: 0,
    appendMode: options.appendMode ?? 'ack',
    appendErrorCode: options.appendErrorCode ?? 'content_too_long',
    echoFunctionCallOnItemCreate: options.echoFunctionCallOnItemCreate ?? false,
    echoFunctionCallName: options.echoFunctionCallName ?? 'echo',
    echoFunctionCallArguments: options.echoFunctionCallArguments ?? '{}',
    availableVoices: options.availableVoices ?? ['xiaomo'],
    voiceSuccessAction: options.voiceSuccessAction ?? 'voice_changed',
    voiceSuccessEcho: options.voiceSuccessEcho ?? 'name',
    pushSessionUpdatedOnReattach: options.pushSessionUpdatedOnReattach ?? true,
    suppressSessionClosed: options.suppressSessionClosed ?? false,
    closeAfterSessionClosed: options.closeAfterSessionClosed ?? false,
    autoAcceptDelegations: options.autoAcceptDelegations ?? true,
    sessionUpdateError: options.sessionUpdateError ?? null,
    cancelReason: options.cancelReason ?? 'cancelled_by_user',
    outputLimits: options.outputLimits ?? {
      speed: { min: 0.5, max: 1.5 },
      volume_db: { min: -20, max: 16 },
      delivery_lead_ms: { min: 300, max: 10000 },
    },
    outputDefaults: options.outputDefaults ?? { speed: 1, volume_db: 0, delivery_lead_ms: 2000 },
    outputSuccessAction: options.outputSuccessAction ?? 'media.output.configured',
    // When set (e.g. 'invalid_public_request'), every media.output.configure is rejected.
    outputError: options.outputError ?? null,
  };
  const delays = { ...DEFAULT_DELAYS, ...(options.delays ?? {}) };

  const state = {
    upgrades: [],
    connections: [],
    events: [],
    sessions: new Map(),
    sessionCloses: [],
    seq: 0,
  };
  const appendBehaviors = [];
  const timers = new Set();
  const delegations = new Map(); // delegationId -> {status, terminal, cancelled, ackedEvents: Map<eventId, ackAction>}
  const allocatedSessionIds = new Set();
  let closedMock = false;
  let connCounter = 0;
  let genCounter = 0;
  let delegationCounter = 0;
  let callCounter = 0;
  let cancelCounter = 0;
  let nextNewSessionId = null;

  // ----- small plumbing -------------------------------------------------------

  function recordEvent(entry) {
    const ev = { seq: ++state.seq, at: Date.now(), ...entry };
    state.events.push(ev);
    return ev;
  }

  function trackTimer(timer) {
    timers.add(timer);
    try {
      timer.unref?.();
    } catch {
      /* ignore */
    }
    return timer;
  }

  function later(conn, ms, fn) {
    if (closedMock) return undefined;
    const delay = Math.max(0, ms || 0);
    const timer = setTimeout(() => {
      conn.timers.delete(timer);
      timers.delete(timer);
      if (closedMock || conn.closed) return;
      if (conn.ws.readyState !== WS_OPEN) return;
      try {
        fn();
      } catch {
        /* mock observer must not crash */
      }
    }, delay);
    conn.timers.add(timer);
    trackTimer(timer);
    return timer;
  }

  function activeConn(connId) {
    if (connId !== undefined && connId !== null) {
      const found = state.connections.find((c) => c.id === connId);
      if (!found) throw new Error(`mock-moss: no connection with id ${connId}`);
      return found;
    }
    for (let i = state.connections.length - 1; i >= 0; i -= 1) {
      const c = state.connections[i];
      if (!c.closed && c.ws.readyState === WS_OPEN) return c;
    }
    throw new Error('mock-moss: no active connection');
  }

  function sendFrame(conn, frame) {
    if (!conn || conn.closed || conn.ws.readyState !== WS_OPEN) return false;
    const action = typeof frame.action === 'string' ? frame.action : null;
    const ev = recordEvent({ dir: 'send', action, connId: conn.id, frame });
    conn.sent.push({ action, frame, at: ev.at, seq: ev.seq });
    try {
      conn.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function sendJson(conn, action, data) {
    return sendFrame(conn, { action, data });
  }

  function sendError(conn, code, { message, clientEventId } = {}) {
    const error = { code, message: message ?? defaultErrorMessage(code) };
    if (clientEventId !== undefined) error.client_event_id = clientEventId;
    return sendJson(conn, 'error', { type: 'error', error });
  }

  function sendBinary(conn, buf) {
    if (!conn || conn.closed || conn.ws.readyState !== WS_OPEN) return false;
    recordEvent({ dir: 'send', action: '__binary__', connId: conn.id, bytes: buf.length });
    conn.sent.push({ action: '__binary__', bytes: buf.length, at: Date.now() });
    try {
      conn.ws.send(buf, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  function writeHttp(socket, status, statusText, body) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    const head =
      `HTTP/1.1 ${status} ${statusText}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${payload.length}\r\n` +
      'Connection: close\r\n' +
      '\r\n';
    try {
      socket.end(Buffer.concat([Buffer.from(head, 'ascii'), payload]));
    } catch {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  // ----- sessions ---------------------------------------------------------------

  function createSessionRecord(id) {
    return {
      id,
      actualModelId: settings.actualModelId,
      instructions: undefined,
      tools: [],
      toolNames: [],
      replyLanguage: undefined,
      idleTimeoutS: undefined,
      wakePolicy: undefined,
      scenario: undefined,
      outputSampleRate: 48000,
      inputSampleRate: 16000,
      output: { ...settings.outputDefaults },
      paused: false,
      attachedAt: 0,
      attachCount: 0,
    };
  }

  function allocateSession() {
    let id;
    if (nextNewSessionId) {
      id = nextNewSessionId;
      nextNewSessionId = null;
    } else if (settings.sessionId && !allocatedSessionIds.has(settings.sessionId) && !state.sessions.has(settings.sessionId)) {
      id = settings.sessionId;
    } else {
      genCounter += 1;
      id = `sess-gen-${String(genCounter).padStart(4, '0')}`;
      while (state.sessions.has(id) || allocatedSessionIds.has(id)) {
        genCounter += 1;
        id = `sess-gen-${String(genCounter).padStart(4, '0')}`;
      }
    }
    allocatedSessionIds.add(id);
    const rec = createSessionRecord(id);
    state.sessions.set(id, rec);
    return rec;
  }

  function rejectAttachFrame(conn, config) {
    const cfg = config && typeof config === 'object' ? config : {};
    const code = cfg.code ?? 'invalid_public_request';
    // `sendError:false` mirrors the real service's cross-user resume rejection:
    // the socket is closed with 1008 without any attach-stage error frame.
    if (cfg.sendError !== false) sendError(conn, code, { message: cfg.message ?? 'invalid or unsupported request' });
    later(conn, cfg.closeDelayMs ?? 5, () => {
      try {
        conn.ws.close(cfg.closeCode ?? 1008, cfg.closeReason ?? 'Invalid attach request');
      } catch {
        /* ignore */
      }
    });
  }

  // ----- frame handlers -----------------------------------------------------------

  const ATTACH_ALLOWED = new Set(['action', 'session_id', 'memory_scope', 'delegation']);

  function resolveAttachReject(frame) {
    const raw = settings.rejectAttach;
    if (!raw) return null;
    if (typeof raw === 'function') {
      try {
        return raw(frame) || null;
      } catch {
        return null;
      }
    }
    // Selective mode: reject only resumes that carry a non-empty session_id;
    // a fresh session (session_id:null) is still accepted.
    if (raw.onlyWithSessionId === true && !(typeof frame.session_id === 'string' && frame.session_id !== '')) return null;
    return raw;
  }

  function handleAttach(conn, frame) {
    const rejectCfg = resolveAttachReject(frame);
    if (rejectCfg) {
      rejectAttachFrame(conn, rejectCfg);
      return;
    }
    for (const key of Object.keys(frame)) {
      if (!ATTACH_ALLOWED.has(key)) {
        // e.g. a `user` field in the body, or media/binary_protocol (P1/P3)
        rejectAttachFrame(conn, { code: 'invalid_public_request' });
        return;
      }
    }
    const delegation = frame.delegation;
    const delegationOk = delegation === 'client' || (isRecord(delegation) && delegation.type === 'client');
    if (!delegationOk) {
      rejectAttachFrame(conn, { code: 'invalid_public_request' });
      return;
    }
    if (frame.memory_scope !== undefined && frame.memory_scope !== 'user' && frame.memory_scope !== 'session') {
      rejectAttachFrame(conn, { code: 'invalid_public_request' });
      return;
    }
    if (frame.session_id !== undefined && frame.session_id !== null && typeof frame.session_id !== 'string') {
      rejectAttachFrame(conn, { code: 'invalid_public_request' });
      return;
    }
    const requestedId = typeof frame.session_id === 'string' && frame.session_id !== '' ? frame.session_id : null;
    const existing = requestedId ? state.sessions.get(requestedId) : undefined;
    const session = existing ?? allocateSession();
    const reattach = Boolean(existing);
    session.attachCount += 1;
    if (!session.attachedAt) session.attachedAt = Date.now();
    conn.session = session;
    conn.attachedSessionId = session.id;
    conn.attachCount += 1;
    conn.taggedMode = false;
    const ack = () => {
      sendJson(conn, 'session_attached', {
        actual_model_id: settings.actualModelId,
        delegation: 'client',
        memory_scope: frame.memory_scope ?? 'session',
        session_id: session.id,
      });
      if (reattach && settings.pushSessionUpdatedOnReattach) {
        // P7: right after a successful reattach the server pushes session.updated{error:"",tools:[]}
        sendJson(conn, 'session.updated', { error: '', tools: [] });
      }
    };
    if (delays.sessionAttached > 0) later(conn, delays.sessionAttached, ack);
    else ack();
  }

  const SESSION_UPDATE_ALLOWED = new Set([
    'persona',
    'instructions',
    'tools',
    'scenario',
    'reply_language',
    'idle_timeout_s',
    'wake_policy',
  ]);

  function validateSessionPatch(patch) {
    if (!isRecord(patch)) return false;
    for (const key of Object.keys(patch)) {
      if (!SESSION_UPDATE_ALLOWED.has(key)) return false;
    }
    if ('instructions' in patch) {
      if (typeof patch.instructions !== 'string') return false;
      if (unicodeLength(patch.instructions) > 16000) return false;
    }
    if ('tools' in patch) {
      if (!Array.isArray(patch.tools)) return false;
      if (patch.tools.length > 128) return false;
    }
    if ('persona' in patch && !isRecord(patch.persona)) return false;
    if ('scenario' in patch && !isRecord(patch.scenario)) return false;
    if ('reply_language' in patch && typeof patch.reply_language !== 'string') return false;
    if ('idle_timeout_s' in patch && (typeof patch.idle_timeout_s !== 'number' || !Number.isFinite(patch.idle_timeout_s) || patch.idle_timeout_s < 0)) return false;
    if ('wake_policy' in patch) {
      const wp = patch.wake_policy;
      const ok = wp === 'speech' || wp === 'none' || (isRecord(wp) && (wp.type === 'speech' || wp.type === 'none'));
      if (!ok) return false;
    }
    return true;
  }

  function handleSessionUpdate(conn, frame) {
    const session = conn.session;
    if (!session) {
      sendError(conn, 'invalid_public_request');
      return;
    }
    if (settings.sessionUpdateError) {
      sendError(conn, settings.sessionUpdateError);
      return;
    }
    const patch = frame.session;
    if (!validateSessionPatch(patch)) {
      sendError(conn, 'invalid_public_request', { message: 'invalid or unsupported request' });
      return;
    }
    const wasPaused = session.paused;
    if ('persona' in patch) session.persona = patch.persona;
    if ('instructions' in patch) session.instructions = patch.instructions;
    if ('tools' in patch) {
      session.tools = patch.tools;
      // Real MOSS echoes tool names in alphabetical order regardless of the registration order sent.
      session.toolNames = patch.tools
        .filter((t) => isRecord(t) && typeof t.name === 'string')
        .map((t) => t.name)
        .sort();
    }
    if ('scenario' in patch) session.scenario = patch.scenario;
    if ('reply_language' in patch) session.replyLanguage = patch.reply_language;
    if ('idle_timeout_s' in patch) session.idleTimeoutS = patch.idle_timeout_s;
    if ('wake_policy' in patch) session.wakePolicy = patch.wake_policy;
    const emit = () => {
      if (wasPaused) {
        session.paused = false;
        sendJson(conn, 'session.resumed', { paused_ms: 62, reason: 'client' });
      }
      const wakeType = isRecord(patch.wake_policy) ? patch.wake_policy.type : patch.wake_policy;
      if (wakeType === 'speech') {
        session.paused = true;
        sendJson(conn, 'session.paused', {
          idle_timeout_s: session.idleTimeoutS ?? 30,
          reason: 'wait_for_speech',
          wake_policy: { type: 'speech' },
        });
      }
      const data = { error: '', tools: session.toolNames.slice() };
      if ('reply_language' in patch) data.reply_language = patch.reply_language;
      sendJson(conn, 'session.updated', data);
    };
    if (delays.sessionUpdated > 0) later(conn, delays.sessionUpdated, emit);
    else emit();
  }

  const MEDIA_CONFIGURE_ALLOWED = new Set(['action', 'profile', 'output_audio', 'input_audio', 'playback', 'video']);

  function handleMediaConfigure(conn, frame) {
    const session = conn.session;
    if (!session) {
      sendError(conn, 'invalid_public_request');
      return;
    }
    for (const key of Object.keys(frame)) {
      if (!MEDIA_CONFIGURE_ALLOWED.has(key)) {
        sendError(conn, 'invalid_public_request');
        return;
      }
    }
    const out = frame.output_audio;
    const inp = frame.input_audio;
    const validOut = isRecord(out) && out.format === 'pcm16' && [16000, 24000, 48000].includes(out.sample_rate);
    const validIn = inp === undefined || (isRecord(inp) && inp.format === 'pcm16');
    const validPlayback = frame.playback === undefined || frame.playback === 'client';
    if (!validOut || !validIn || !validPlayback) {
      sendError(conn, 'invalid_public_request');
      return;
    }
    session.outputSampleRate = out.sample_rate;
    session.inputSampleRate = 16000;
    const data = {
      available: {
        input_audio: ['pcm16', 'opus'],
        output_audio: ['pcm16', 'opus', 'mp3'],
        profiles: ['low', 'standard'],
        video_codecs: ['vp9', 'vp8', 'h264'],
      },
      error: '',
      input_audio: { channels: 1, format: 'pcm16', framing: 's16le', sample_rate: 16000 },
      output_audio: { channels: 1, format: 'pcm16', framing: 's16le', sample_rate: out.sample_rate },
      playback: 'client',
      profile: 'custom',
      video: { interval_ms: 1000, jpeg_quality: 0.75, max_long_side: 512 },
    };
    if (delays.mediaConfigured > 0) later(conn, delays.mediaConfigured, () => sendJson(conn, 'media.configured', data));
    else sendJson(conn, 'media.configured', data);
  }

  function handleMediaMode(conn, frame) {
    if (frame.binary_protocol === 'tagged-v1') {
      conn.taggedMode = true;
      return; // silent accept, no ack (P2 #15)
    }
    sendError(conn, 'invalid_public_request');
  }

  const MEDIA_OUTPUT_KEYS = ['speed', 'volume_db', 'delivery_lead_ms'];
  const MEDIA_OUTPUT_ALLOWED = new Set(['action', ...MEDIA_OUTPUT_KEYS]);

  function handleMediaOutputConfigure(conn, frame) {
    const session = conn.session;
    if (!session) {
      sendError(conn, 'invalid_public_request');
      return;
    }
    const present = MEDIA_OUTPUT_KEYS.filter((key) => frame[key] !== undefined);
    const knownOnly = Object.keys(frame).every((key) => MEDIA_OUTPUT_ALLOWED.has(key));
    const inRange = present.every((key) => {
      const value = frame[key];
      const limit = settings.outputLimits[key];
      return typeof value === 'number' && Number.isFinite(value) && value >= limit.min && value <= limit.max;
    });
    if (!knownOnly || present.length === 0 || !inRange) {
      sendError(conn, 'invalid_public_request', { message: 'invalid or unsupported request' });
      return;
    }
    const reply = () => {
      if (settings.outputError) {
        sendError(conn, settings.outputError);
        return;
      }
      // Cumulative semantics: fields omitted from the request keep their current value.
      for (const key of present) session.output[key] = frame[key];
      sendJson(conn, settings.outputSuccessAction, { ...session.output });
    };
    if (delays.mediaOutput > 0) later(conn, delays.mediaOutput, reply);
    else reply();
  }

  function handlePing(conn, frame) {
    if (!settings.pongEnabled) return;
    if (settings.dropNextPongs > 0) {
      settings.dropNextPongs -= 1;
      return;
    }
    sendJson(conn, 'pong', { client_timestamp: frame.timestamp, server_recv_timestamp: Date.now() });
  }

  function handleSessionClose(conn) {
    const session = conn.session;
    const sessionId = session ? session.id : null;
    const usage = {
      audio_duration_ms: session ? Math.max(0, Math.round(Date.now() - session.attachedAt)) : 0,
      video_duration_ms: 0,
      web_search_count: 0,
    };
    state.sessionCloses.push({ connId: conn.id, sessionId, at: Date.now() });
    if (settings.suppressSessionClosed) return;
    const reply = () => {
      sendJson(conn, 'session.closed', { session_id: sessionId, usage });
      if (settings.closeAfterSessionClosed) {
        later(conn, 5, () => {
          try {
            conn.ws.close(1000);
          } catch {
            /* ignore */
          }
        });
      }
    };
    if (delays.sessionClosed > 0) later(conn, delays.sessionClosed, reply);
    else reply();
  }

  function handleChangeVoice(conn, frame) {
    const name = frame.voice_name;
    const ok = typeof name === 'string' && Array.isArray(settings.availableVoices) && settings.availableVoices.includes(name);
    const reply = () => {
      if (ok) {
        const echo = settings.voiceSuccessEcho === 'voice_name'
          ? { voice_name: name }
          : settings.voiceSuccessEcho === 'none'
            ? {}
            : { name };
        sendJson(conn, settings.voiceSuccessAction, echo);
      }
      else sendError(conn, 'voice_unavailable', { message: '音色不可用或无权访问' });
    };
    if (delays.voice > 0) later(conn, delays.voice, reply);
    else reply();
  }

  function delegationRecord(id) {
    let rec = delegations.get(id);
    if (!rec) {
      rec = { id, status: 'active', terminal: false, cancelled: false, ackedEvents: new Map() };
      delegations.set(id, rec);
    }
    return rec;
  }

  function handleAppend(conn, frame) {
    const action = frame.action;
    const eventId = frame.event_id;
    const delegationId = frame.delegation_id;
    const content = frame.content;
    const status = frame.status;
    if (
      typeof eventId !== 'string' ||
      eventId === '' ||
      typeof content !== 'string' ||
      !['in_progress', 'completed', 'failed'].includes(status)
    ) {
      sendError(conn, 'invalid_public_request', { clientEventId: typeof eventId === 'string' && eventId !== '' ? eventId : undefined });
      return;
    }
    const unbound = delegationId === undefined || delegationId === null || delegationId === '';
    if (unbound) {
      // Probe P13b: standalone thinking/commentary append is accepted without a
      // delegation id and acked with delegation_id:null.
      const ackAction = action === 'session.thinking.append' ? 'session.thinking.appended' : 'session.commentary.appended';
      const chars = unicodeLength(content);
      const delayMs = delays.appendAck ?? 0;
      if (chars === 0) {
        later(conn, delayMs, () => sendError(conn, 'invalid_content', { clientEventId: eventId }));
        return;
      }
      if (chars > 2000) {
        later(conn, delayMs, () => sendError(conn, 'content_too_long', { clientEventId: eventId }));
        return;
      }
      later(conn, delayMs, () => sendJson(conn, ackAction, { client_event_id: eventId, delegation_id: null, type: ackAction }));
      return;
    }
    let behavior = null;
    if (appendBehaviors.length > 0) behavior = appendBehaviors.shift();
    const mode = behavior?.mode ?? settings.appendMode ?? 'ack';
    const delayMs = behavior?.delayMs ?? delays.appendAck ?? 0;
    if (mode === 'drop') return; // never answer -> client ack timeout
    if (mode === 'reject') {
      const code = behavior?.code ?? settings.appendErrorCode ?? 'content_too_long';
      later(conn, delayMs, () => sendError(conn, code, { clientEventId: eventId }));
      return;
    }
    const chars = unicodeLength(content);
    if (chars === 0) {
      later(conn, delayMs, () => sendError(conn, 'invalid_content', { clientEventId: eventId }));
      return;
    }
    if (chars > 2000) {
      later(conn, delayMs, () => sendError(conn, 'content_too_long', { clientEventId: eventId }));
      return;
    }
    const rec = delegations.get(delegationId);
    if (!rec && !settings.autoAcceptDelegations) {
      later(conn, delayMs, () => sendError(conn, 'unknown_delegation_id', { clientEventId: eventId }));
      return;
    }
    const delegation = rec ?? delegationRecord(delegationId);
    const ackAction = action === 'session.thinking.append' ? 'session.thinking.appended' : 'session.commentary.appended';
    const alreadyAcked = delegation.ackedEvents.get(eventId);
    if (alreadyAcked !== undefined) {
      // same event_id resent -> ack again (protocol-level idempotent replay, P5b/P5c)
      later(conn, delayMs, () =>
        sendJson(conn, ackAction, { client_event_id: eventId, delegation_id: delegationId, type: ackAction }),
      );
      return;
    }
    if (delegation.terminal) {
      later(conn, delayMs, () => sendError(conn, 'delegation_terminal', { clientEventId: eventId }));
      return;
    }
    delegation.ackedEvents.set(eventId, ackAction);
    if (status === 'completed' || status === 'failed') {
      delegation.terminal = true;
      delegation.status = status;
    }
    later(conn, delayMs, () =>
      sendJson(conn, ackAction, { client_event_id: eventId, delegation_id: delegationId, type: ackAction }),
    );
  }

  function handleDelegationCancel(conn, frame) {
    const id = frame.delegation_id;
    if (typeof id !== 'string' || id === '') {
      sendError(conn, 'delegation_cancel_failed', { message: 'request could not be accepted' });
      return;
    }
    const rec = delegations.get(id);
    if (!rec) {
      sendError(conn, 'delegation_cancel_failed', { message: 'request could not be accepted' });
      return;
    }
    if (rec.cancelled) return; // repeated cancel of an already cancelled id is silent (P6)
    rec.cancelled = true;
    rec.status = 'cancelled';
    cancelCounter += 1;
    const data = {
      delegation_id: id,
      event_id: `evt_cancel_${cancelCounter}`,
      reason: settings.cancelReason,
      type: 'session.delegation.cancelled',
    };
    if (delays.delegationCancel > 0) later(conn, delays.delegationCancel, () => sendJson(conn, 'session.delegation.cancelled', data));
    else sendJson(conn, 'session.delegation.cancelled', data);
  }

  function handleConversationItemCreate(conn, frame) {
    const item = frame.item;
    if (!isRecord(item) || item.type !== 'function_call_output' || typeof item.call_id !== 'string' || item.call_id === '' || typeof item.output !== 'string') {
      sendError(conn, 'invalid_public_request');
      return;
    }
    if (settings.echoFunctionCallOnItemCreate) {
      // Trap echo: a conversation.item.created carrying the ORIGINAL function_call
      // item with the SAME call_id but the wrong type. The client must not treat
      // this as the function_call_output echo and must not send response.create yet.
      sendJson(conn, 'conversation.item.created', {
        type: 'conversation.item.created',
        item: {
          id: `item_${item.call_id}`,
          type: 'function_call',
          call_id: item.call_id,
          name: settings.echoFunctionCallName,
          arguments: settings.echoFunctionCallArguments,
          status: 'completed',
        },
      });
    }
    const echo = () => {
      sendJson(conn, 'conversation.item.created', {
        type: 'conversation.item.created',
        item: {
          call_id: item.call_id,
          id: item.call_id.startsWith('item_') ? item.call_id : `item_${item.call_id}`,
          type: 'function_call_output',
        },
      });
    };
    if ((delays.itemCreated ?? 0) > 0) later(conn, delays.itemCreated, echo);
    else echo();
  }

  function handleResponseCreate(conn, frame) {
    const response = frame.response;
    if (!isRecord(response) || !Array.isArray(response.call_ids) || response.call_ids.some((id) => typeof id !== 'string')) {
      sendError(conn, 'invalid_public_request');
      return;
    }
    // No ack in the real protocol; the continuation follows as output.* frames.
  }

  function handleFrame(conn, frame) {
    const action = frame && typeof frame.action === 'string' ? frame.action : null;
    if (!action) return;
    switch (action) {
      case 'attach_session':
        handleAttach(conn, frame);
        return;
      case 'session.update':
        handleSessionUpdate(conn, frame);
        return;
      case 'media.configure':
        handleMediaConfigure(conn, frame);
        return;
      case 'media.output.configure':
        handleMediaOutputConfigure(conn, frame);
        return;
      case 'media.mode':
        handleMediaMode(conn, frame);
        return;
      case 'mic_state':
        return; // silent accept
      case 'ping':
        handlePing(conn, frame);
        return;
      case 'session.close':
        handleSessionClose(conn);
        return;
      case 'change_voice':
        handleChangeVoice(conn, frame);
        return;
      case 'session.thinking.append':
      case 'session.commentary.append':
        handleAppend(conn, frame);
        return;
      case 'session.delegation.cancel':
        handleDelegationCancel(conn, frame);
        return;
      case 'conversation.item.create':
        handleConversationItemCreate(conn, frame);
        return;
      case 'response.create':
        handleResponseCreate(conn, frame);
        return;
      case 'playback.chunk.completed':
      case 'playback.completed':
      case 'playback.stopped':
        return; // receipts recorded in state.events
      default:
        sendError(conn, 'invalid_public_request', { message: 'invalid or unsupported request' });
    }
  }

  // ----- connection lifecycle -----------------------------------------------------

  function handleConnection(ws, req) {
    connCounter += 1;
    const conn = {
      id: connCounter,
      ws,
      url: req.url ?? '',
      headers: { ...req.headers },
      received: [],
      sent: [],
      binaries: [],
      attachedSessionId: null,
      session: null,
      attachCount: 0,
      taggedMode: false,
      closed: false,
      closeCode: null,
      closeReason: '',
      timers: new Set(),
      pingTimer: null,
      pongsSincePing: 0,
      missedPings: 0,
      parked: false,
    };
    state.connections.push(conn);
    recordEvent({ dir: 'system', action: '__connection__', connId: conn.id });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data);
        const tagged = conn.taggedMode && buf.length > 0 && buf[0] === 0;
        conn.binaries.push({
          bytes: buf.length,
          firstByte: buf[0],
          data: buf,
          tagged: conn.taggedMode,
          pcm: tagged ? Buffer.from(buf.subarray(1)) : Buffer.from(buf),
          at: Date.now(),
        });
        recordEvent({ dir: 'recv', action: '__binary__', connId: conn.id, bytes: buf.length, firstByte: buf[0] });
        return;
      }
      let frame;
      try {
        frame = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8'));
      } catch {
        return;
      }
      if (!isRecord(frame)) return;
      const action = typeof frame.action === 'string' ? frame.action : null;
      const ev = recordEvent({ dir: 'recv', action, connId: conn.id, frame });
      conn.received.push({ action, frame, at: ev.at, seq: ev.seq });
      handleFrame(conn, frame);
    });
    ws.on('pong', () => {
      conn.pongsSincePing += 1;
    });
    ws.on('close', (code, reason) => {
      conn.closed = true;
      conn.closeCode = code;
      conn.closeReason = reason ? reason.toString() : '';
      for (const timer of conn.timers) {
        clearTimeout(timer);
        clearInterval(timer);
        timers.delete(timer);
      }
      conn.timers.clear();
      if (conn.pingTimer) {
        clearInterval(conn.pingTimer);
        timers.delete(conn.pingTimer);
        conn.pingTimer = null;
      }
      recordEvent({ dir: 'system', action: '__close__', connId: conn.id, code, reason: conn.closeReason });
    });
    ws.on('error', () => {
      /* ignore */
    });

    if (settings.pingIntervalMs > 0) {
      conn.pingTimer = setInterval(() => {
        if (closedMock || conn.closed || conn.parked) return;
        if (ws.readyState !== WS_OPEN) return;
        if (conn.pongsSincePing > 0) {
          conn.missedPings = 0;
        } else {
          conn.missedPings += 1;
        }
        conn.pongsSincePing = 0;
        try {
          ws.ping();
        } catch {
          /* ignore */
        }
        if (conn.missedPings >= settings.parkAfterMissedPings && settings.parkOnMissingPong) {
          conn.parked = true;
          const parkedConn = conn;
          if (parkedConn.pingTimer) {
            clearInterval(parkedConn.pingTimer);
            timers.delete(parkedConn.pingTimer);
            parkedConn.pingTimer = null;
          }
          later(conn, settings.parkDelayMs, () => {
            try {
              ws.close(1001, 'parked');
            } catch {
              /* ignore */
            }
          });
        }
      }, settings.pingIntervalMs);
      trackTimer(conn.pingTimer);
    }
  }

  // ----- HTTP + WS server -----------------------------------------------------------

  const server = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('mock-moss: websocket endpoint\n');
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });
  wss.on('connection', (ws, req) => handleConnection(ws, req));

  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '';
    const headers = { ...req.headers };
    const rec = { url, headers, at: Date.now() };
    if (closedMock) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    if (settings.rateLimitFirstN > 0) {
      settings.rateLimitFirstN -= 1;
      rec.status = 429;
      state.upgrades.push(rec);
      writeHttp(
        socket,
        429,
        'Too Many Requests',
        JSON.stringify({
          error: {
            message: 'concurrency_limit_exceeded',
            type: 'rate_limit_error',
            param: null,
            code: 'concurrency_limit_exceeded',
          },
        }),
      );
      return;
    }
    if (settings.apiKey !== null && settings.apiKey !== undefined) {
      if (headers.authorization !== `Bearer ${settings.apiKey}`) {
        rec.status = 401;
        state.upgrades.push(rec);
        writeHttp(
          socket,
          401,
          'Unauthorized',
          JSON.stringify({ error: { message: 'invalid api key', type: 'authentication_error', param: null, code: 'invalid_api_key' } }),
        );
        return;
      }
    }
    rec.status = 101;
    state.upgrades.push(rec);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  // ----- public controller ------------------------------------------------------------

  const mock = {
    url: `ws://${host}:${actualPort}/v1/realtime`,
    port: actualPort,
    host,
    settings,
    delays,
    state,
    get activeConnection() {
      return state.connections[state.connections.length - 1] ?? null;
    },
    get delegationCount() {
      return delegations.size;
    },
    received(action, connId) {
      return state.events.filter((e) => e.dir === 'recv' && e.action === action && (connId === undefined || e.connId === connId));
    },
    sent(action, connId) {
      return state.events.filter((e) => e.dir === 'send' && e.action === action && (connId === undefined || e.connId === connId));
    },
    injectFrame(actionOrFrame, data, connId) {
      const conn = activeConn(connId);
      if (typeof actionOrFrame === 'string') {
        return sendJson(conn, actionOrFrame, data ?? {});
      }
      if (isRecord(actionOrFrame)) return sendFrame(conn, actionOrFrame);
      throw new Error('mock-moss: injectFrame expects an action string or a frame object');
    },
    injectBinary(buf, connId) {
      const conn = activeConn(connId);
      return sendBinary(conn, Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    },
    injectDelegation(partial = {}, connId) {
      delegationCounter += 1;
      const n = delegationCounter;
      const dlgIn = isRecord(partial.delegation) ? partial.delegation : {};
      const delegation = {
        id: dlgIn.id ?? `dlg_mock_${String(n).padStart(4, '0')}`,
        target: dlgIn.target ?? 'client',
        type: dlgIn.type ?? 'delegation',
      };
      const data = {
        event_id: partial.event_id ?? `evt_mock_${n}`,
        delegation,
        purpose: 'task',
        objective: 'mock objective',
        context: [{ role: 'user', content: 'mock task' }],
        offset_ms: 1234,
        owner_turn_id: '2',
        ...partial,
        delegation,
      };
      const rec = delegationRecord(delegation.id);
      rec.status = 'active';
      sendJson(activeConn(connId), 'session.delegation.created', data);
      return data;
    },
    injectDelegationCancel(delegationId, opts = {}) {
      const rec = delegations.get(delegationId);
      if (rec) {
        rec.cancelled = true;
        rec.status = 'cancelled';
      }
      cancelCounter += 1;
      const data = {
        delegation_id: delegationId,
        event_id: opts.eventId ?? `evt_cancel_push_${cancelCounter}`,
        reason: opts.reason ?? 'cancelled_by_user',
        type: 'session.delegation.cancelled',
      };
      sendJson(activeConn(opts.connId), 'session.delegation.cancelled', data);
      return data;
    },
    injectFunctionCall(opts = {}) {
      callCounter += 1;
      const callId = opts.callId ?? `call_mock_${String(callCounter).padStart(4, '0')}`;
      const responseId = opts.responseId ?? 'run-mock-1';
      const args = opts.arguments ?? '{}';
      const data = {
        call_id: callId,
        name: opts.name ?? 'echo',
        arguments: args,
        output_index: opts.outputIndex ?? 0,
        response_id: responseId,
        item_id: opts.itemId ?? `item_${callId}`,
      };
      const conn = activeConn(opts.connId);
      sendJson(conn, 'response.function_call_arguments.done', data);
      if (opts.withResponseDone) {
        sendJson(conn, 'response.done', {
          status: 'completed',
          response: {
            id: responseId,
            output: [{ type: 'function_call', name: data.name, call_id: callId, status: 'completed', arguments: args }],
          },
        });
      }
      return data;
    },
    injectAudio(opts = {}) {
      const conn = activeConn(opts.connId);
      const chunkId = opts.chunkId ?? '1';
      const runId = opts.runId ?? 'run-mock-1';
      const turnId = opts.turnId ?? '1';
      const buf = opts.pcm ? Buffer.from(opts.pcm) : Buffer.alloc(480, 1);
      const context = { chunk_id: chunkId, run_id: runId, turn_id: turnId };
      if (opts.durationMs !== undefined) context.duration_ms = opts.durationMs;
      if (opts.includeContext !== false) sendJson(conn, 'response.audio.context', context);
      sendBinary(conn, buf);
      return { context, bytes: buf.length };
    },
    injectPaused(partial = {}, connId) {
      const data = {
        idle_timeout_s: 30,
        reason: 'wait_for_speech',
        wake_policy: { type: 'speech' },
        ...partial,
      };
      sendJson(activeConn(connId), 'session.paused', data);
      return data;
    },
    injectResumed(partial = {}, connId) {
      const data = { paused_ms: 62, reason: 'client', ...partial };
      sendJson(activeConn(connId), 'session.resumed', data);
      return data;
    },
    /** Abruptly drop (default terminate -> client sees 1006) or close every live connection. */
    dropActive({ mode = 'terminate', code = 1011, reason = 'mock-drop' } = {}) {
      let count = 0;
      for (const conn of state.connections) {
        if (conn.closed || conn.ws.readyState === WebSocket.CLOSED) continue;
        count += 1;
        try {
          if (mode === 'terminate') conn.ws.terminate();
          else conn.ws.close(code, reason);
        } catch {
          /* ignore */
        }
      }
      return count;
    },
    /** Next attach requesting the old session id gets a fresh id (unknown-session semantics, P7.1). */
    expireSession(newId) {
      state.sessions.clear();
      if (newId) nextNewSessionId = newId;
      else {
        genCounter += 1;
        nextNewSessionId = `sess-expired-${String(genCounter).padStart(4, '0')}`;
      }
      return nextNewSessionId;
    },
    queueAppendBehavior(behavior) {
      appendBehaviors.push(behavior);
      return behavior;
    },
    clearAppendBehaviors() {
      appendBehaviors.length = 0;
    },
    setDelay(key, ms) {
      delays[key] = ms;
    },
    setPongEnabled(enabled) {
      settings.pongEnabled = Boolean(enabled);
    },
    setParkOnMissingPong(enabled) {
      settings.parkOnMissingPong = Boolean(enabled);
    },
    setAttachReject(value) {
      settings.rejectAttach = value;
    },
    setSessionUpdateError(code) {
      settings.sessionUpdateError = code;
    },
    async close() {
      if (closedMock) return;
      closedMock = true;
      for (const timer of timers) {
        clearTimeout(timer);
        clearInterval(timer);
      }
      timers.clear();
      for (const conn of state.connections) {
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        try {
          server.closeAllConnections?.();
        } catch {
          /* ignore */
        }
      });
      try {
        await new Promise((resolve) => {
          wss.close(() => resolve());
        });
      } catch {
        /* ignore */
      }
    },
  };

  return mock;
}

export default startMockMoss;
