/**
 * Cross-end diagnostics parity (L3 Low): the keys Android's
 * `ClientDiagnostics.kt` writes on the wire must be exactly the keys the Host
 * gateway's `client-diagnostics` whitelist accepts, with matching -1 sentinel
 * and upper-bound semantics.
 *
 * Both sources are parsed READ-ONLY here: this test never edits Android code
 * and never reaches into gateway internals — it extracts the whitelist literals
 * from `src/gateway/server.ts` and then also drives a real `RemoteGateway` with
 * the exact wire defaults/boundary values the Kotlin data classes declare.
 *
 * Values that cannot be derived mechanically from the Kotlin `toJson()` are
 * listed explicitly with their provenance:
 *  - `routeEv0..routeEv15` are 16 literal keys in both sources (not a dynamic
 *    pattern); they are covered by exact set equality below.
 *  - `overrunSuspected` is a Kotlin `Long` but the Host validates it in a
 *    special branch (non-negative safe integer OR legacy boolean), so it is
 *    not in INT_KEYS.
 *  - `phase`, `active`, `mutedWhileCapturing` are validated in special
 *    branches; `attachBranch` / `playbackGateReason` are enum sets.
 *  - The -1-capable keys `overrunCount` and `startToFirstFrameMs` default to
 *    0L in Kotlin but are documented as dynamically set to -1; the Host's
 *    minus-one set is checked against Kotlin's -1 literals plus these two.
 *  - The explicit upper bounds are a manual cross-reading of the Kotlin KDoc
 *    ranges (`scoLastState` 0..4, `routeEvCount` 0..16, 0/1 flags, permille
 *    0..1000, PCM peak/rms 0..32768) against the Host MAX_OVERRIDES map.
 *  - `lastRebuildGapMs` accepts down to -60000 on the Host for legacy clients;
 *    current Android only sends a real positive gap or -1. This is a Host
 *    backward-compatibility floor, not a sentinel Android emits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import './helpers/mock-dsh.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KOTLIN_PATH = path.join(
  ROOT, 'android', 'app', 'src', 'main', 'java', 'com', 'mossconcertante', 'protocol', 'ClientDiagnostics.kt',
);
const SERVER_PATH = path.join(ROOT, 'src', 'gateway', 'server.ts');
const ktSource = readFileSync(KOTLIN_PATH, 'utf8');
const serverSource = readFileSync(SERVER_PATH, 'utf8');
/** Kotlin comments flattened (leading ` * ` removed) for KDoc substring checks. */
const ktDocFlat = ktSource.replace(/\r?\n\s*\*\s?/gu, ' ');

const { RemoteGateway } = await import('../src/gateway/server.ts');

/* -------------------------------------------------------------------------- */
/* Read-only parsers                                                          */
/* -------------------------------------------------------------------------- */

/** Keys put by `<className>.toJson()` in ClientDiagnostics.kt, in source order. */
function toJsonKeys(className) {
  const classStart = ktSource.indexOf(`data class ${className}(`);
  assert.ok(classStart >= 0, `${className} exists in ClientDiagnostics.kt`);
  const toJsonStart = ktSource.indexOf('fun toJson(): JSONObject = JSONObject()', classStart);
  assert.ok(toJsonStart >= 0, `${className}.toJson() exists`);
  const nextClass = ktSource.indexOf('\ndata class ', toJsonStart);
  const body = ktSource.slice(toJsonStart, nextClass === -1 ? undefined : nextClass);
  const keys = [...body.matchAll(/\.put\("([^"]+)",/gu)].map((match) => match[1]);
  assert.ok(keys.length > 0, `${className}.toJson() puts keys`);
  assert.equal(new Set(keys).size, keys.length, `${className}.toJson() has no duplicate keys`);
  return keys;
}

/** Constructor defaults of the Kotlin data class: name -> { type, value }. */
function kotlinDefaults(className) {
  const start = ktSource.indexOf(`data class ${className}(`);
  assert.ok(start >= 0, `${className} exists in ClientDiagnostics.kt`);
  const end = ktSource.indexOf('\n) {', start);
  assert.ok(end > start, `${className} signature closes`);
  const signature = ktSource.slice(start, end);
  const defaults = new Map();
  for (const match of signature.matchAll(/^\s*val ([A-Za-z0-9_]+): (Long|String|Boolean) = ([^,\n]+),/gmu)) {
    const [, name, type, raw] = match;
    let value;
    if (type === 'Long') value = Number(raw.trim().replace(/_/gu, '').replace(/L$/u, ''));
    else if (type === 'Boolean') value = raw.trim() === 'true';
    else value = JSON.parse(raw.trim());
    const expected = type === 'Long' ? 'number' : type === 'Boolean' ? 'boolean' : 'string';
    assert.equal(typeof value, expected, `${className}.${name} default parses as ${type}`);
    defaults.set(name, { type, value });
  }
  return defaults;
}

/** Host `const NAME = [ ... ] as const;` literal list. */
function hostArray(name) {
  const start = serverSource.indexOf(`const ${name}`);
  assert.ok(start >= 0, `${name} exists in src/gateway/server.ts`);
  const open = serverSource.indexOf('= [', start);
  const close = serverSource.indexOf('] as const;', open);
  assert.ok(open > start && close > open, `${name} array bounds found`);
  const body = serverSource.slice(open, close);
  return [...body.matchAll(/'([A-Za-z0-9_]+)'/gu)].map((match) => match[1]);
}

/** Host `const NAME = new Set([ ... ]);` literal set (including the empty string). */
function hostSet(name) {
  const start = serverSource.indexOf(`const ${name}`);
  assert.ok(start >= 0, `${name} exists in src/gateway/server.ts`);
  const open = serverSource.indexOf('= new Set([', start);
  const close = serverSource.indexOf(']);', open);
  assert.ok(open > start && close > open, `${name} set bounds found`);
  const body = serverSource.slice(open, close);
  return [...body.matchAll(/'([^'\n]*)'/gu)].map((match) => match[1]);
}

/** Host `const NAME = Object.freeze({ key: number, ... });` map. */
function hostNumberMap(name) {
  const start = serverSource.indexOf(`const ${name}`);
  assert.ok(start >= 0, `${name} exists in src/gateway/server.ts`);
  const open = serverSource.indexOf('= Object.freeze({', start);
  const close = serverSource.indexOf('});', open);
  assert.ok(open > start && close > open, `${name} object bounds found`);
  const body = serverSource.slice(open, close);
  return Object.fromEntries(
    [...body.matchAll(/([A-Za-z0-9_]+)\s*:\s*(-?[\d_]+)\s*,/gu)]
      .map((match) => [match[1], Number(match[2].replace(/_/gu, ''))]),
  );
}

/** Host `const NAME = -60_000;` numeric constant. */
function hostNumberConst(name) {
  const match = serverSource.match(new RegExp(`const ${name}\\s*=\\s*(-?[\\d_]+)\\s*;`, 'u'));
  assert.ok(match, `${name} exists in src/gateway/server.ts`);
  return Number(match[1].replace(/_/gu, ''));
}

/* -------------------------------------------------------------------------- */
/* Parsed key sets + explicit cross-end expectations                          */
/* -------------------------------------------------------------------------- */

const ANDROID_UPLINK_KEYS = toJsonKeys('ClientUplinkCounters');
const ANDROID_CAPTURE_KEYS = toJsonKeys('ClientCaptureCounters');
const ANDROID_UPLINK_DEFAULTS = kotlinDefaults('ClientUplinkCounters');
const ANDROID_CAPTURE_DEFAULTS = kotlinDefaults('ClientCaptureCounters');

const HOST_UPLINK_INT_KEYS = hostArray('CLIENT_DIAGNOSTICS_UPLINK_INT_KEYS');
const HOST_UPLINK_MINUS_ONE_KEYS = new Set(hostSet('CLIENT_DIAGNOSTICS_UPLINK_MINUS_ONE_KEYS'));
const HOST_CAPTURE_INT_KEYS = hostArray('CLIENT_DIAGNOSTICS_CAPTURE_INT_KEYS');
const HOST_CAPTURE_MINUS_ONE_KEYS = new Set(hostSet('CLIENT_DIAGNOSTICS_CAPTURE_MINUS_ONE_KEYS'));
const HOST_CAPTURE_ASCII_KEYS = hostArray('CLIENT_DIAGNOSTICS_CAPTURE_ASCII_KEYS');
const HOST_CAPTURE_MAX_OVERRIDES = hostNumberMap('CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES');
const HOST_ATTACH_BRANCH_VALUES = new Set(hostSet('CLIENT_DIAGNOSTICS_ATTACH_BRANCH_VALUES'));
const HOST_PLAYBACK_GATE_REASONS = new Set(hostSet('CLIENT_DIAGNOSTICS_PLAYBACK_GATE_REASONS'));

// Fields the gateway validates OUTSIDE the generic sanitizeClientCounterGroup
// (handleClientDiagnosticsFrame in server.ts). They are not in INT_KEYS /
// ASCII_KEYS / the enum sets, so list them explicitly:
//   phase                string <= 32 chars
//   active               boolean
//   mutedWhileCapturing  boolean (legacy/optional; Android always writes it)
//   overrunSuspected     non-negative safe integer OR legacy boolean (Android: Long)
// attachBranch and playbackGateReason are enum strings validated against
// HOST_ATTACH_BRANCH_VALUES / HOST_PLAYBACK_GATE_REASONS respectively.
const HOST_CAPTURE_SPECIAL_KEYS = ['phase', 'active', 'mutedWhileCapturing', 'overrunSuspected'];

// Android KDoc / Long-default contract read manually from ClientDiagnostics.kt;
// must equal the Host's explicit inclusive upper bounds.
const ANDROID_CAPTURE_MAX_BOUNDS = {
  scoLastState: 4, // KDoc: 0 none, 1 ERROR, 2 DISCONNECTED, 3 CONNECTING, 4 CONNECTED
  routeEvCount: 16, // KDoc: 0..16
  btCandidateAtAttach: 1, // -1 unknown, 0/1
  speakerphoneOn: 1, // -1 unknown, 0/1
  isBluetoothScoOn: 1, // -1 unknown, 0/1
  playbackGateTimedOut: 1, // 0/1
  playbackTrackGainPermille: 1000, // permille
  playbackPcmGainPermille: 1000, // permille 0..1000
  playbackGainCapPermille: 1000, // permille
  playbackPcmClipPermilleLast: 1000, // permille 0..1000
  playbackPcmClipPermilleMax: 1000, // permille 0..1000
  playbackPcmPeakLast: 32768, // KDoc: 0..32768
  playbackPcmPeakMax: 32768, // KDoc: 0..32768
  playbackPcmRmsLast: 32768, // KDoc: 0..32768
  // Headset usage experiment / output-mismatch evidence (Android KDoc):
  playbackExpectedUsage: 2, // 0 unknown, 1 media, 2 voice
  playbackHeadsetExpectedUsage: 2, // 0 none, 1 media (A), 2 voice (B)
  playbackUsageBuiltMask: 3, // bitmask bit0(1)=MEDIA, bit1(2)=VOICE_COMMUNICATION; 0..3
  playbackHeadsetExperiment: 1, // 0 variant A, 1 variant B
  playbackHeadsetExperimentStatus: 3, // status bits, 0..3
  playbackUsageOutputMismatchUsage: 2, // 0 none, 1 media, 2 voice
  outputRoutedRetained: 1, // 0 fresh/never sampled, 1 retained last real sample
  audioModeRetained: 1, // 0 fresh, 1 retained last in-call mode
};

const ANDROID_ATTACH_BRANCH_VALUES = ['', 'pending', 'connected', 'builtin', 'other', 'none'];
const ANDROID_PLAYBACK_GATE_REASONS = [
  '', 'bt-route-pending', 'bt-route-ready', 'bt-output-routed', 'bt-route-fallback', 'timeout',
  'bt-route-settling', 'bt-retry-wait',
];

/* -------------------------------------------------------------------------- */
/* Static parity                                                              */
/* -------------------------------------------------------------------------- */

test('diagnostics parity (static): Android toJson keys equal the Host capture/uplink whitelist exactly; every Android-written key is accepted', () => {
  // Uplink: 30 keys, exact equality.
  assert.deepEqual(
    new Set(ANDROID_UPLINK_KEYS),
    new Set(HOST_UPLINK_INT_KEYS),
    'Android uplink keys == Host CLIENT_DIAGNOSTICS_UPLINK_INT_KEYS',
  );
  for (const key of ANDROID_UPLINK_KEYS) {
    assert.ok(HOST_UPLINK_INT_KEYS.includes(key), `Android uplink key ${key} is accepted by the Host whitelist`);
    assert.ok(ANDROID_UPLINK_DEFAULTS.has(key), `Android uplink key ${key} has a declared Kotlin default`);
  }

  // Capture: every Android key belongs to exactly one Host acceptance group.
  const groups = {
    int: new Set(HOST_CAPTURE_INT_KEYS),
    ascii: new Set(HOST_CAPTURE_ASCII_KEYS),
    // The two enum-valued keys; their tokens are checked against the enum
    // sets separately below.
    enum: new Set(['attachBranch', 'playbackGateReason']),
    special: new Set(HOST_CAPTURE_SPECIAL_KEYS),
  };
  const hostAccepted = new Set([...groups.int, ...groups.ascii, ...groups.enum, ...groups.special]);
  for (const key of ANDROID_CAPTURE_KEYS) {
    assert.ok(hostAccepted.has(key), `Android capture key ${key} is accepted by the Host whitelist`);
    assert.ok(ANDROID_CAPTURE_DEFAULTS.has(key), `Android capture key ${key} has a declared Kotlin default`);
    const matches = Object.entries(groups).filter(([, set]) => set.has(key)).map(([name]) => name);
    assert.equal(matches.length, 1, `capture key ${key} belongs to exactly one Host validation group (got ${matches.join('+')})`);
  }
  assert.deepEqual(
    new Set(ANDROID_CAPTURE_KEYS),
    hostAccepted,
    'Android capture keys == Host accepted capture keys (no wire key is silently dropped, no Host key is dead)',
  );

  // The 16 route-event ring keys are literal in both sources; assert them by
  // name rather than trusting a pattern.
  for (let i = 0; i < 16; i += 1) {
    const key = `routeEv${i}`;
    assert.ok(ANDROID_CAPTURE_KEYS.includes(key), `Android writes literal ${key}`);
    assert.ok(groups.ascii.has(key), `Host accepts literal ${key} as printable ASCII`);
  }

  // Special-branch evidence in the real frame handler.
  const handlerStart = serverSource.indexOf('private handleClientDiagnosticsFrame(');
  assert.ok(handlerStart >= 0, 'handleClientDiagnosticsFrame exists');
  const nextPrivate = serverSource.indexOf('\n  private ', handlerStart + 10);
  const handler = serverSource.slice(handlerStart, nextPrivate === -1 ? undefined : nextPrivate);
  assert.match(handler, /captureRaw\.phase/u, 'phase has a dedicated handler branch');
  assert.match(handler, /typeof captureRaw\.active === 'boolean'/u, 'active has a dedicated boolean branch');
  assert.match(handler, /typeof captureRaw\.mutedWhileCapturing === 'boolean'/u, 'mutedWhileCapturing has a dedicated boolean branch');
  assert.match(handler, /Object\.hasOwn\(captureRaw, 'overrunSuspected'\)/u, 'overrunSuspected has a dedicated branch');
  assert.match(handler, /CLIENT_DIAGNOSTICS_ATTACH_BRANCH_VALUES\.has\(captureRaw\.attachBranch\)/u, 'attachBranch is validated against its enum set');
  assert.match(handler, /CLIENT_DIAGNOSTICS_PLAYBACK_GATE_REASONS\.has\(captureRaw\.playbackGateReason\)/u, 'playbackGateReason is validated against its enum set');

  // Enum tokens: Host sets == Android-documented tokens (the Kotlin KDoc for
  // attachBranch lists pending/connected/builtin/other/none; the
  // playbackGateReason KDoc lists the gate tokens). Every non-empty token is
  // present in the Kotlin source (read-only substring check).
  assert.deepEqual([...HOST_ATTACH_BRANCH_VALUES].sort(), [...ANDROID_ATTACH_BRANCH_VALUES].sort());
  assert.deepEqual([...HOST_PLAYBACK_GATE_REASONS].sort(), [...ANDROID_PLAYBACK_GATE_REASONS].sort());
  for (const token of [...ANDROID_ATTACH_BRANCH_VALUES, ...ANDROID_PLAYBACK_GATE_REASONS]) {
    if (token !== '') assert.ok(ktSource.includes(token), `Android KDoc documents enum token ${token}`);
  }
});

test('diagnostics parity (static): -1 sentinel sets match Android -1 defaults/KDoc; legacy gap floor agrees', () => {
  // Uplink: Android defaults two keys to -1L; the Host accepts exactly those.
  const androidUplinkMinusOne = [...ANDROID_UPLINK_DEFAULTS.entries()]
    .filter(([, def]) => def.type === 'Long' && def.value === -1)
    .map(([key]) => key);
  assert.deepEqual(new Set(androidUplinkMinusOne), new Set(['lastSeq', 'allocatedSeq']));
  assert.deepEqual(
    HOST_UPLINK_MINUS_ONE_KEYS,
    new Set(androidUplinkMinusOne),
    'Host uplink minus-one set == Android uplink -1L defaults',
  );

  // Capture: Android defaults 22 Long keys to -1L (including the three gain
  // permille fields, -1 = no track) and playbackUsageOutputMismatchOutputType;
  // two more are documented as
  // dynamically reported as -1 (`overrunCount` when the platform does not
  // expose it, `startToFirstFrameMs` until known).
  const androidCaptureDefaultMinusOne = [...ANDROID_CAPTURE_DEFAULTS.entries()]
    .filter(([, def]) => def.type === 'Long' && def.value === -1)
    .map(([key]) => key);
  for (const key of ['playbackTrackGainPermille', 'playbackPcmGainPermille', 'playbackGainCapPermille', 'playbackUsageOutputMismatchOutputType']) {
    assert.ok(androidCaptureDefaultMinusOne.includes(key), `${key} defaults to -1L on Android (valid -1.. upper bound)`);
  }
  assert.ok(ktDocFlat.includes('`overrunCount` is -1 when the platform does not expose it'), 'KDoc documents overrunCount=-1 dynamically');
  assert.ok(ktDocFlat.includes('`startToFirstFrameMs` and `lastRebuildGapMs` are -1 until known'), 'KDoc documents startToFirstFrameMs=-1 dynamically');
  assert.deepEqual(
    HOST_CAPTURE_MINUS_ONE_KEYS,
    new Set([...androidCaptureDefaultMinusOne, 'overrunCount', 'startToFirstFrameMs']),
    'Host capture minus-one set == Android -1L defaults + the two documented dynamic -1 fields',
  );
  for (const key of HOST_CAPTURE_MINUS_ONE_KEYS) {
    assert.ok(HOST_CAPTURE_INT_KEYS.includes(key), `minus-one key ${key} is a whitelisted numeric capture key`);
    assert.ok(ANDROID_CAPTURE_KEYS.includes(key), `minus-one key ${key} is written by Android`);
  }

  // Legacy Host-only lower bound (-60000) for the signed gap field: Android
  // normalizes it to a positive real gap or -1, the floor only protects old
  // clients and is not part of the sentinel set.
  assert.equal(hostNumberConst('CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN'), -60_000);
  assert.match(serverSource, /lastRebuildGapMs:\s*CLIENT_DIAGNOSTICS_LAST_REBUILD_GAP_MIN/u);
  assert.equal(HOST_CAPTURE_MINUS_ONE_KEYS.has('lastRebuildGapMs'), true);
  assert.ok(ANDROID_CAPTURE_KEYS.includes('lastRebuildGapMs'));
});

test('diagnostics parity (static): Host inclusive upper bounds match the Android KDoc/default contract exactly', () => {
  assert.deepEqual(
    HOST_CAPTURE_MAX_OVERRIDES,
    ANDROID_CAPTURE_MAX_BOUNDS,
    'Host CLIENT_DIAGNOSTICS_CAPTURE_MAX_OVERRIDES == Android-documented ranges',
  );
  for (const key of Object.keys(HOST_CAPTURE_MAX_OVERRIDES)) {
    assert.ok(ANDROID_CAPTURE_KEYS.includes(key), `bounded key ${key} is written by Android`);
    assert.equal(ANDROID_CAPTURE_DEFAULTS.get(key)?.type, 'Long', `bounded key ${key} is a Kotlin Long on the wire`);
    assert.ok(HOST_CAPTURE_INT_KEYS.includes(key), `bounded key ${key} is in the Host numeric whitelist`);
  }
  // Every Android numeric capture field is either bounded above or unbounded;
  // the six stream-volume indices are -1-capable with no upper bound.
  for (const key of ['playbackVoiceCallVolume', 'playbackVoiceCallVolumeMax', 'playbackMusicVolume',
    'playbackMusicVolumeMax', 'playbackScoVolume', 'playbackScoVolumeMax']) {
    assert.equal(HOST_CAPTURE_MINUS_ONE_KEYS.has(key), true, `${key} accepts -1`);
    assert.equal(Object.hasOwn(HOST_CAPTURE_MAX_OVERRIDES, key), false, `${key} has no Host upper bound`);
  }
  assert.equal(Object.hasOwn(HOST_CAPTURE_MAX_OVERRIDES, 'playbackUsageSwitches'), false, 'playbackUsageSwitches has no Host upper bound');
  assert.equal(ANDROID_CAPTURE_DEFAULTS.get('playbackUsageSwitches')?.type, 'Long');
});

/* -------------------------------------------------------------------------- */
/* Behavioral parity through a real RemoteGateway                             */
/* -------------------------------------------------------------------------- */

const TOKEN = 'mlg_parity_token_0123456789abcdefghijklmnop';

function createHostFixture() {
  const reports = [];
  const noop = () => {};
  const unsubscribe = () => {};
  const host = {
    getCallState: () => 'idle',
    getCallStatus: () => undefined,
    sendAudioUp: noop,
    onAudioOut: unsubscribe,
    onTranscript: unsubscribe,
    onRunAudioEnd: unsubscribe,
    onStateChange: unsubscribe,
    onInteractionResolved: unsubscribe,
    onInteractionNew: unsubscribe,
    onPlaybackEvent: () => false,
    interrupt: noop,
    mute: noop,
    startCall: async () => ({ state: 'attached' }),
    stopCall: async () => ({ stopped: false, state: 'idle' }),
    pendingInteractions: () => [],
    answerInteraction: () => false,
    setCredential: async () => ({}),
    reportClientDiagnostics: (report) => reports.push(report),
  };
  return { host, reports };
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function withGateway(fn) {
  const fixture = createHostFixture();
  const gateway = new RemoteGateway({
    port: 0,
    host: fixture.host,
    tokens: {
      async verifyToken(token) {
        return token === TOKEN ? { id: 'tok-parity', tokenHash: 'hash-parity', label: 'parity', createdAt: 1 } : undefined;
      },
    },
  });
  await gateway.start();
  const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/audio`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  try {
    // Attach the message listener BEFORE awaiting 'open': the gateway's
    // initial state frame may arrive in the same packet as the handshake and
    // be emitted right after 'open'.
    const opened = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const stateReceived = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for initial state frame')), 2000);
      ws.on('message', function onMessage(data) {
        try {
          const frame = JSON.parse(data.toString());
          if (frame.type === 'state') {
            clearTimeout(timer);
            ws.off('message', onMessage);
            resolve(frame);
          }
        } catch {
          /* not a JSON text frame */
        }
      });
      ws.once('close', (code) => {
        clearTimeout(timer);
        reject(new Error(`ws closed before the initial state frame (code ${code})`));
      });
    });
    // Authenticated handshake snapshot: proves the server-side connection is
    // registered before the first diagnostics frame is sent.
    await Promise.all([opened, stateReceived]);
    await fn({
      async send(uplink, capture) {
        const before = fixture.reports.length;
        ws.send(JSON.stringify({
          type: 'client-diagnostics',
          schema: 'moss-concertante/client-diagnostics/v1',
          v: 1,
          final: false,
          at: Date.now(),
          uptimeMs: 1,
          uplink,
          capture,
        }));
        await waitFor(() => fixture.reports.length === before + 1, 2000, 'diagnostics report forwarded to host');
        return fixture.reports.at(-1);
      },
    });
  } finally {
    try { ws.terminate(); } catch { /* ignore */ }
    await gateway.dispose();
  }
}

/** The exact wire object Android's Kotlin constructor defaults produce. */
function androidWireDefaults(className) {
  const defaults = kotlinDefaults(className);
  const wire = {};
  for (const key of toJsonKeys(className)) {
    const def = defaults.get(key);
    assert.ok(def, `${className}.${key} has a Kotlin default`);
    wire[key] = def.value;
  }
  return wire;
}

test('diagnostics parity (behavioral): a real gateway accepts every Android-written key at its wire default and enforces the same -1 / upper-bound semantics', async () => {
  const uplinkDefaults = androidWireDefaults('ClientUplinkCounters');
  const captureDefaults = androidWireDefaults('ClientCaptureCounters');
  const uplinkKeys = Object.keys(uplinkDefaults);
  const captureKeys = Object.keys(captureDefaults);
  const captureLongKeys = captureKeys.filter((key) => ANDROID_CAPTURE_DEFAULTS.get(key)?.type === 'Long');
  const boundedKeys = Object.keys(ANDROID_CAPTURE_MAX_BOUNDS);
  const captureDefaultsCopy = () => ({ ...captureDefaults });

  await withGateway(async ({ send }) => {
    // 1. Wire defaults (also the exact frame shape an Android attach sends):
    //    every Android key lands without a single field being dropped.
    const defaultsReport = await send(uplinkDefaults, captureDefaults);
    assert.deepEqual(defaultsReport.uplink, uplinkDefaults, `all ${uplinkKeys.length} Android uplink keys at wire defaults pass through unchanged`);
    assert.deepEqual(defaultsReport.capture, captureDefaults, `all ${captureKeys.length} Android capture keys at wire defaults pass through unchanged`);

    // 2. -1 sentinel semantics: every numeric field set to -1 keeps ONLY the
    //    Android-documented -1-capable keys; every other numeric field drops,
    //    and the non-numeric siblings of the same frame survive.
    const uplinkMinusOne = Object.fromEntries(uplinkKeys.map((key) => [key, -1]));
    const captureMinusOne = captureDefaultsCopy();
    for (const key of captureLongKeys) captureMinusOne[key] = -1;
    const minusOneReport = await send(uplinkMinusOne, captureMinusOne);
    assert.deepEqual(
      Object.keys(minusOneReport.uplink).sort(),
      [...new Set(ANDROID_UPLINK_KEYS.filter((key) => ['lastSeq', 'allocatedSeq'].includes(key)))].sort(),
      'uplink -1: only lastSeq/allocatedSeq survive',
    );
    const expectedCaptureMinusOne = [...HOST_CAPTURE_MINUS_ONE_KEYS].sort();
    assert.deepEqual(
      Object.keys(minusOneReport.capture).filter((key) => captureLongKeys.includes(key)).sort(),
      expectedCaptureMinusOne,
      'capture -1: exactly the Android-documented -1-capable keys survive; all other numbers drop',
    );
    for (const key of captureKeys) {
      if (captureLongKeys.includes(key)) continue;
      assert.deepEqual(minusOneReport.capture[key], captureDefaults[key], `non-numeric sibling ${key} survives a frame with invalid numbers`);
    }

    // 3. Below the lower bound: -2 is rejected for every numeric field except
    //    the legacy Host floor on lastRebuildGapMs (documented -60000).
    const uplinkBelow = Object.fromEntries(uplinkKeys.map((key) => [key, -2]));
    const captureBelow = captureDefaultsCopy();
    for (const key of captureLongKeys) captureBelow[key] = -2;
    const belowReport = await send(uplinkBelow, captureBelow);
    assert.deepEqual(belowReport.uplink, {}, 'uplink -2: no field is accepted below the -1 lower bound');
    assert.deepEqual(
      Object.keys(belowReport.capture).filter((key) => captureLongKeys.includes(key)).sort(),
      ['lastRebuildGapMs'],
      'capture -2: only the legacy lastRebuildGapMs floor (-60000) accepts it; all other numbers drop',
    );
    const gapFloor = captureDefaultsCopy();
    gapFloor.lastRebuildGapMs = -60_000;
    const gapFloorReport = await send(uplinkDefaults, gapFloor);
    assert.equal(gapFloorReport.capture.lastRebuildGapMs, -60_000, 'legacy lastRebuildGapMs=-60000 is accepted');
    const gapBelowFloor = captureDefaultsCopy();
    gapBelowFloor.lastRebuildGapMs = -60_001;
    const gapBelowFloorReport = await send(uplinkDefaults, gapBelowFloor);
    assert.equal(Object.hasOwn(gapBelowFloorReport.capture, 'lastRebuildGapMs'), false, 'lastRebuildGapMs=-60001 drops only itself');
    assert.deepEqual({ ...gapBelowFloorReport.capture, lastRebuildGapMs: gapFloor.lastRebuildGapMs }, gapFloor, 'only the out-of-range gap field is dropped');

    // 4. Inclusive upper bounds: the endpoint (1000 / 32768 / 1 / 4 / 16) is
    //    accepted; max + 1 drops ONLY that field and every sibling survives.
    const atMax = captureDefaultsCopy();
    for (const key of boundedKeys) atMax[key] = ANDROID_CAPTURE_MAX_BOUNDS[key];
    const atMaxReport = await send(uplinkDefaults, atMax);
    assert.deepEqual(atMaxReport.capture, atMax, 'every bounded Android field passes at its inclusive upper endpoint');
    assert.deepEqual(atMaxReport.uplink, uplinkDefaults, 'uplink is untouched by capture bounds');
    const overMax = captureDefaultsCopy();
    for (const key of boundedKeys) overMax[key] = ANDROID_CAPTURE_MAX_BOUNDS[key] + 1;
    const overMaxReport = await send(uplinkDefaults, overMax);
    for (const key of boundedKeys) {
      assert.equal(Object.hasOwn(overMaxReport.capture, key), false, `${key}=max+1 is rejected`);
    }
    for (const key of captureKeys) {
      if (boundedKeys.includes(key)) continue;
      assert.deepEqual(overMaxReport.capture[key], captureDefaults[key], `sibling ${key} survives every bounded field exceeding max`);
    }
    assert.deepEqual(overMaxReport.uplink, uplinkDefaults, 'whole uplink group survives capture over-bound fields');

    // 5. No accidental upper bound: every numeric Android field without an
    //    explicit Host max accepts a large safe integer (and -1 is not needed).
    const hugeSafe = Number.MAX_SAFE_INTEGER;
    const huge = captureDefaultsCopy();
    for (const key of captureLongKeys) {
      if (!boundedKeys.includes(key)) huge[key] = hugeSafe;
    }
    const hugeReport = await send(Object.fromEntries(uplinkKeys.map((key) => [key, hugeSafe])), huge);
    assert.deepEqual(hugeReport.capture, huge, 'unbounded capture numbers accept MAX_SAFE_INTEGER');
    assert.deepEqual(hugeReport.uplink, Object.fromEntries(uplinkKeys.map((key) => [key, hugeSafe])), 'all uplink counters accept MAX_SAFE_INTEGER');
  });
});
