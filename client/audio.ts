/**
 * Desktop local audio for dsh-moss-concertante (A4).
 *
 * The Web UI runs in the owner's browser next to the plugin gateway. When a
 * call is live the overlay starts this client:
 *
 *  - Capture: `getUserMedia({audio:{echoCancellation, noiseSuppression,
 *    autoGainControl, sampleRate:16000, channelCount:1}})`. Browsers may
 *    silently ignore processing constraints, so right after capture the track's
 *    real `getSettings()` is checked (`evaluateCaptureConstraints`); if any of
 *    echoCancellation / noiseSuppression / autoGainControl is not reported true
 *    the client retries once with `applyConstraints` and publishes the final
 *    report in `snapshot.captureConstraints` (the overlay warns explicitly).
 *    An inline `AudioWorkletProcessor` then resamples the context rate (usually
 *    48 kHz) to 16 kHz mono and emits PCM16 frames of 512 samples (1024 bytes,
 *    base64) over the gateway's loopback `ws://127.0.0.1:<port>/audio`
 *    WebSocket. Authentication is a short-lived single-use ticket minted by
 *    the owner-only `audio.ticket` RPC; the long-lived gateway token never
 *    reaches the browser.
 *  - Mute is per audio WS connection with TWO layers: explicit local toggles
 *    send `{type:'mute', muted}` on this socket only (never `muted:false` on
 *    open) and drive the explicit switch/UI; connection-scoped `state` frames
 *    carry `explicitMuted` (this connection's WS flag), `muted` (the EFFECTIVE
 *    uplink mute, global layer folded in) and `globalMuted` (Host-wide layer).
 *    The worklet gate drops local uplink while `muted || hostEffectiveMuted`;
 *    the local mute button can never lift the Host global layer. Older Hosts
 *    without `explicitMuted`/`globalMuted` use `muted` as the explicit value;
 *    Hosts without any field keep the local state.
 *  - Playback: every downstream `audio` frame is decoded from base64 PCM16 at
 *    the frame's own `sampleRate` (16/24/48 kHz) into an `AudioBuffer` of that
 *    rate and scheduled on one `AudioContext`. `played` is sent only from the
 *    source node's real `ended` event; `playedRun` once the run signalled that
 *    all of its audio was delivered (the non-terminal `scopeEnd:true` on the
 *    last chunk of a `response.audio.done` scope, OR the true terminal
 *    `audioEnd`) and every received chunk of the run finished playing;
 *    `interrupt` flushes the queue and reports how many milliseconds were
 *    actually heard.
 *
 * H-1 two-signal semantics:
 *  - `scopeEnd:true` (always `last:false`) rides on the last chunk of an audio
 *    scope that MOSS closed with `response.audio.done`. Real MOSS only emits
 *    the assistant transcript + `response.ended` AFTER the client reports
 *    `playedRun` (→ `playback.completed`), so the client must treat a fully
 *    played `scopeEnd` run as complete even though no `audioEnd` arrived yet.
 *  - `audioEnd` is sent only at a true run terminal (response.ended / stop /
 *    interrupt / hang-up / teardown). It can arrive after the run already
 *    reported `playedRun` from `scopeEnd`; `completedRuns` makes that a no-op.
 *    A `last:true` chunk alone still never triggers `playedRun`.
 * Finishing a run never adds its id to the permanently-ignored set; only
 * interrupted/abandoned runs do. If the same run legitimately continues after
 * a scope end / `audioEnd`, its new chunks are played again but `playedRun` is
 * still sent at most once per run id.
 *
 * M-4: a run is TAINTED (no `playedRun`) when the gateway reports
 * `audioEnd.dropped > 0` for it, or when this client had to shed one of its
 * audio frames from the pre-ready pending buffer. Per-chunk `played` receipts
 * stay truthful for the chunks that really finished playing.
 *
 * The pure helpers at the top (resampling, PCM16, base64, frame chunking,
 * played-ms computation and the worklet source text) are unit-tested under
 * plain Node in `test/desktop-audio.test.mjs`; the browser-only orchestration
 * is exercised through static review and the manual acceptance checklist.
 */
import type { VoiceApi } from './api';
import type { AudioTicketGrant } from './types';

/** MOSS upstream audio format: 16 kHz mono PCM16 little-endian. */
export const TARGET_INPUT_RATE = 16000;
/** Gateway limit: one uplink frame decodes to at most 1024 bytes. */
export const MAX_UPLINK_FRAME_BYTES = 1024;
/** 1024 bytes / 2 bytes per sample = 512 samples per frame. */
export const UPLINK_SAMPLES_PER_FRAME = MAX_UPLINK_FRAME_BYTES / 2;
/** Worklet processor name registered inside the AudioWorkletGlobalScope. */
export const WORKLET_PROCESSOR_NAME = 'moss-pcm16-uplink';
/** Small lead so the first scheduled buffer never starts late. */
export const PLAYBACK_LEAD_SECONDS = 0.03;
/** WebSocket readyState OPEN. */
const WS_OPEN = 1;
/** Base delay of the exponential reconnect backoff (milliseconds). */
export const RECONNECT_BASE_DELAY_MS = 500;
/** Ceiling of the exponential reconnect backoff (milliseconds). */
export const RECONNECT_MAX_DELAY_MS = 8000;
/** Jitter applied around the exponential delay: ±25%. */
export const RECONNECT_JITTER_RATIO = 0.25;
/** Hard cap on consecutive reconnect attempts before the client gives up (terminal fail). */
export const MAX_RECONNECT_ATTEMPTS = 12;
/** Application-level keepalive cadence for the desktop audio socket (matches Android). */
export const PING_INTERVAL_MS = 10_000;
/** How many run ids are remembered (ignored/tainted/completed sets are each bounded by this). */
const IGNORED_RUN_MEMORY = 128;
/** Upper bound on audio/audioEnd frames buffered while playback is not ready yet (P3-1). */
const MAX_PENDING_PLAYBACK_FRAMES = 512;

/* -------------------------------------------------------------------------- */
/* Pure DSP / encoding helpers                                                 */
/* -------------------------------------------------------------------------- */

/** Clamp a float sample in [-1, 1] to a signed 16-bit integer. */
export function clampFloatToPcm16(sample: number): number {
  if (!Number.isFinite(sample)) return 0;
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
}

/** Float samples -> PCM16 samples (clamped). */
export function floatToPcm16(samples: ArrayLike<number>): Int16Array {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    out[index] = clampFloatToPcm16(samples[index] ?? 0);
  }
  return out;
}

/** PCM16 little-endian bytes -> float samples in [-1, 1). */
export function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.length / 2);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const lo = bytes[index * 2] ?? 0;
    const hi = bytes[index * 2 + 1] ?? 0;
    let value = lo | (hi << 8);
    if (value >= 0x8000) value -= 0x10000;
    out[index] = value / 0x8000;
  }
  return out;
}

/** PCM16 samples -> little-endian bytes (the format MOSS and the gateway speak). */
export function pcm16ToLittleEndianBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index] ?? 0;
    bytes[index * 2] = value & 0xff;
    bytes[index * 2 + 1] = (value >> 8) & 0xff;
  }
  return bytes;
}

/**
 * Linear-interpolation resampler for ONE contiguous block of float samples.
 * (The AudioWorklet keeps a fractional position/carry buffer across blocks so
 * streaming does not drift; this exported single-block version is the same
 * math and is what the unit tests pin down.)
 */
export function resampleToPcm16(input: ArrayLike<number>, inputRate: number, outputRate: number = TARGET_INPUT_RATE): Int16Array {
  if (!Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) return new Int16Array(0);
  const length = input.length;
  if (length === 0) return new Int16Array(0);
  if (inputRate === outputRate) return floatToPcm16(input);
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.floor((length - 1) / ratio) + 1);
  const out = new Int16Array(outLength);
  for (let index = 0; index < outLength; index += 1) {
    const position = index * ratio;
    const lower = Math.floor(position);
    const fraction = position - lower;
    const a = input[lower] ?? 0;
    const b = input[Math.min(lower + 1, length - 1)] ?? a;
    out[index] = clampFloatToPcm16(a + (b - a) * fraction);
  }
  return out;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP: Readonly<Record<string, number>> = (() => {
  const table: Record<string, number> = {};
  for (let index = 0; index < B64_ALPHABET.length; index += 1) table[B64_ALPHABET.charAt(index)] = index;
  return table;
})();

/** Canonical base64 (with padding) of a byte array; environment independent. */
export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += B64_ALPHABET.charAt((triple >> 18) & 63) + B64_ALPHABET.charAt((triple >> 12) & 63);
    if (b1 === undefined) out += '==';
    else if (b2 === undefined) out += `${B64_ALPHABET.charAt((triple >> 6) & 63)}=`;
    else out += B64_ALPHABET.charAt((triple >> 6) & 63) + B64_ALPHABET.charAt(triple & 63);
  }
  return out;
}

/** Tolerant base64 decoder: ignores padding/whitespace, never throws. */
export function decodeBase64(text: string): Uint8Array {
  if (typeof text !== 'string' || text.length === 0) return new Uint8Array(0);
  const clean = text.replace(/[^A-Za-z0-9+/]/gu, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (let index = 0; index < clean.length; index += 1) {
    const value = B64_LOOKUP[clean.charAt(index)];
    if (value === undefined) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (buffer >> bits) & 0xff;
      written += 1;
      buffer &= bits > 0 ? (1 << bits) - 1 : 0;
    }
  }
  return written === out.length ? out : out.subarray(0, written);
}

/* -------------------------------------------------------------------------- */
/* Uplink frame chunking                                                       */
/* -------------------------------------------------------------------------- */

export interface UplinkAudioFrame {
  readonly type: 'audio';
  /** Strictly increasing per connection (starts at 0). */
  readonly seq: number;
  /** Base64 of <= 1024 bytes of 16 kHz mono PCM16LE. */
  readonly data: string;
}

/**
 * Re-chunks arbitrary PCM16 blocks from the worklet into gateway-valid
 * `{type:'audio', seq, data}` frames of exactly 512 samples (1024 bytes).
 * State is tiny and pure: the same prefix always yields the same frames.
 */
export class UplinkFrameBuilder {
  private seq: number;
  private pending: Int16Array = new Int16Array(0);

  constructor(startSeq = 0) {
    this.seq = Number.isSafeInteger(startSeq) && startSeq >= 0 ? startSeq : 0;
  }

  /** Sequence number the next emitted frame will carry. */
  get nextSeq(): number {
    return this.seq;
  }

  /** Number of samples waiting for a full frame. */
  get pendingSamples(): number {
    return this.pending.length;
  }

  /** Append samples; returns zero or more complete frames. */
  push(samples: Int16Array): UplinkAudioFrame[] {
    if (!(samples instanceof Int16Array) || samples.length === 0) return [];
    const merged = new Int16Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);
    const frames: UplinkAudioFrame[] = [];
    let offset = 0;
    while (merged.length - offset >= UPLINK_SAMPLES_PER_FRAME) {
      const chunk = merged.subarray(offset, offset + UPLINK_SAMPLES_PER_FRAME);
      frames.push({
        type: 'audio',
        seq: this.seq,
        data: encodeBase64(pcm16ToLittleEndianBytes(chunk)),
      });
      this.seq += 1;
      offset += UPLINK_SAMPLES_PER_FRAME;
    }
    this.pending = merged.slice(offset);
    return frames;
  }

  /** Drop buffered partial-frame samples (mute / stop), keeping the seq counter. */
  dropPending(): void {
    this.pending = new Int16Array(0);
  }

  /** Drop buffered samples and restart sequence numbering at 0 (new call). */
  reset(): void {
    this.pending = new Int16Array(0);
    this.seq = 0;
  }
}

/* -------------------------------------------------------------------------- */
/* Played-ms accounting (pure)                                                 */
/* -------------------------------------------------------------------------- */

export interface PlaybackSpan {
  /** AudioContext time (seconds) at which this chunk was scheduled to start. */
  readonly startTime: number;
  /** AudioContext time (seconds) at which its last sample finishes. */
  readonly endTime: number;
  /** True only when the node's natural `ended` event fired. */
  readonly played: boolean;
  /** True when a user interrupt/stop cancelled the chunk before it finished. */
  readonly cancelled?: boolean;
}

/**
 * How many milliseconds of the given chunks were actually heard at context
 * time `now`: fully-played chunks count their whole duration, the currently
 * sounding chunk counts only up to `now`, queued/future chunks count zero.
 */
export function playedMsOfRun(spans: readonly PlaybackSpan[], now: number): number {
  let ms = 0;
  for (const span of spans) {
    if (span.cancelled === true) continue;
    const duration = Math.max(0, span.endTime - span.startTime);
    if (span.played) {
      ms += duration * 1000;
      continue;
    }
    if (Number.isFinite(now) && now > span.startTime) {
      ms += Math.max(0, Math.min(now, span.endTime) - span.startTime) * 1000;
    }
  }
  return Math.round(ms);
}

/**
 * `playedMs` in the audible (output) timeline (P3-7). `AudioContext.currentTime`
 * is the RENDER clock: the sample rendered at context time `t` reaches the
 * speakers roughly `outputLatency` seconds later. So the amount actually heard
 * at render time `now` equals `playedMsOfRun(spans, now - outputLatency)`.
 * (The pure `playedMsOfRun` above stays documented in render-clock units.)
 */
export function playedMsOfRunAtOutput(spans: readonly PlaybackSpan[], now: number, outputLatencySeconds: number): number {
  const latency = Number.isFinite(outputLatencySeconds) && outputLatencySeconds > 0 ? outputLatencySeconds : 0;
  return playedMsOfRun(spans, Math.max(0, now - latency));
}

/** Minimal run shape needed to pick which run an interrupt should report (P2-3). */
export interface InterruptRunLike {
  readonly runId: string;
  readonly chunks: readonly PlaybackSpan[];
}

/**
 * Deterministic interrupt run selection (P2-3): only a run with at least one
 * chunk that is ACTUALLY audible at `now` (`startTime <= now < endTime`,
 * not cancelled) is eligible. Future runs (chunks that have not started yet)
 * and runs whose chunks all finished playing are never selected. Among
 * eligible runs, the one whose audible chunk started most recently wins; ties
 * break toward the later run in insertion order.
 */
export function selectInterruptRun<T extends InterruptRunLike>(runs: readonly T[], now: number): T | undefined {
  if (!Number.isFinite(now)) return undefined;
  let best: T | undefined;
  let bestStart = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    let activeStart = Number.NEGATIVE_INFINITY;
    for (const chunk of run.chunks) {
      if (chunk.cancelled === true) continue;
      if (chunk.played === true) continue; // finished chunks are no longer audible
      if (!Number.isFinite(chunk.startTime) || !Number.isFinite(chunk.endTime)) continue;
      if (chunk.startTime <= now && now < chunk.endTime && chunk.startTime > activeStart) activeStart = chunk.startTime;
    }
    if (activeStart === Number.NEGATIVE_INFINITY) continue;
    if (best === undefined || activeStart >= bestStart) {
      best = run;
      bestStart = activeStart;
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* AudioWorklet processor source (inlined; loaded from a Blob URL)             */
/* -------------------------------------------------------------------------- */

/**
 * Plain-JS AudioWorkletProcessor text. It is intentionally dependency-free and
 * loaded via `URL.createObjectURL(new Blob([source]))` so the client bundle
 * needs no separate chunk. It:
 *  - mixes the first input channel down to mono,
 *  - linearly resamples from the AudioContext's `sampleRate` to 16000 Hz with
 *    a fractional position + carry buffer (no drift across 128-frame blocks),
 *  - emits 512-sample Int16Array buffers (1024 bytes) as transferables.
 */
export const WORKLET_PROCESSOR_SOURCE = [
  "'use strict';",
  '// dsh-moss-concertante PCM16 uplink AudioWorkletProcessor (16 kHz mono, 512-sample frames).',
  'const TARGET_RATE = 16000;',
  'const FRAME_SAMPLES = 512;',
  'function toPcm16(value) {',
  '  if (!isFinite(value)) return 0;',
  '  if (value < -1) value = -1;',
  '  if (value > 1) value = 1;',
  '  return Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);',
  '}',
  'class MossPcm16UplinkProcessor extends AudioWorkletProcessor {',
  '  constructor() {',
  '    super();',
  '    this.ratio = sampleRate / TARGET_RATE;',
  '    this.buffer = new Float32Array(0);',
  '    this.position = 0;',
  '    this.pending = new Int16Array(FRAME_SAMPLES);',
  '    this.pendingLength = 0;',
  '    this.alive = true;',
  '    this.port.onmessage = function (event) {',
  "      if (event.data && event.data.type === 'stop') this.alive = false;",
  '    }.bind(this);',
  '  }',
  '  emit(sample) {',
  '    this.pending[this.pendingLength] = toPcm16(sample);',
  '    this.pendingLength += 1;',
  '    if (this.pendingLength >= FRAME_SAMPLES) {',
  '      const frame = this.pending;',
  '      this.pending = new Int16Array(FRAME_SAMPLES);',
  '      this.pendingLength = 0;',
  "      this.port.postMessage({ type: 'pcm', buffer: frame.buffer }, [frame.buffer]);",
  '    }',
  '  }',
  '  process(inputs) {',
  '    if (!this.alive) return false;',
  '    const input = inputs[0] && inputs[0][0];',
  '    if (!input || input.length === 0) return true;',
  '    const merged = new Float32Array(this.buffer.length + input.length);',
  '    merged.set(this.buffer, 0);',
  '    merged.set(input, this.buffer.length);',
  '    let position = this.position;',
  '    while (position + 1 < merged.length) {',
  '      const index = Math.floor(position);',
  '      const frac = position - index;',
  '      const a = merged[index];',
  '      const b = merged[index + 1];',
  '      this.emit(a + (b - a) * frac);',
  '      position += this.ratio;',
  '    }',
  '    // Keep the last input sample as the interpolation anchor for the next block',
  '    // (dropping it would lose one sample per block and drift the output rate).',
  '    let drop = Math.floor(position);',
  '    if (drop > merged.length - 1) drop = merged.length - 1;',
  '    if (drop > 0) {',
  '      this.buffer = merged.slice(drop);',
  '      position -= drop;',
  '    } else {',
  '      this.buffer = merged;',
  '    }',
  '    this.position = position;',
  '    return true;',
  '  }',
  '}',
  "registerProcessor('moss-pcm16-uplink', MossPcm16UplinkProcessor);",
  '',
].join('\n');

/* -------------------------------------------------------------------------- */
/* Per-connection mute rules (pure, no browser APIs)                           */
/* -------------------------------------------------------------------------- */

/**
 * Desktop per-connection mute rules (two-layer semantics, aligned with the
 * Android `MuteSyncPolicy.onServerState`).
 *
 * Host contract:
 *  - `state.muted` is the EFFECTIVE uplink mute for the receiving connection
 *    (`globalMuted || explicitMuted`).
 *  - `state.explicitMuted` is this connection's own WS `mute` flag; only it
 *    drives the desktop's explicit switch and microphone-button UI.
 *  - `state.globalMuted` is the Host-wide layer (RPC call.mute / HTTP
 *    `/control/mute`). It closes the local uplink gate and shows a hint, but
 *    never flips the explicit switch; the local mute button cannot lift it.
 *  - An older per-connection Host reports only `muted`, which was then this
 *    connection's own explicit value: use it as both explicit and effective.
 *  - An old Host reports none of them: keep the local state.
 *
 * Privacy invariant: while a local toggle is pending only a matching
 * `explicitMuted` is accepted; a mismatching (stale) state frame is ignored in
 * full, including its effective/global values. The local worklet gate is
 * `muted || hostEffectiveMuted`, so an optimistic local unmute never opens the
 * gate while the Host still reports the connection effectively muted.
 */
export interface ServerMuteReport {
  /** `state.explicitMuted`; null when the Host did not report it. */
  readonly explicitMuted: boolean | null;
  /** `state.muted` (effective uplink mute); null when not reported. */
  readonly effectiveMuted: boolean | null;
  /** `state.globalMuted`; null when the Host did not report it. */
  readonly globalMuted: boolean | null;
}

export interface ConnectionMuteState {
  /**
   * Explicit local mute switch + UI state. Follows Host `explicitMuted` (or
   * legacy `state.muted` when `explicitMuted` is absent), never the global
   * layer alone.
   */
  readonly muted: boolean;
  /**
   * Explicit local value sent (or queued) on this socket and still awaiting a
   * matching Host `state.explicitMuted` (legacy: `state.muted`). `null` means
   * local and Host agree (or an old Host never reports it).
   */
  readonly pending: boolean | null;
  /** Host-reported effective uplink mute for this connection (global layer folded in). */
  readonly hostEffectiveMuted: boolean;
  /** Host-reported global mute layer (`state.globalMuted`): visible hint only, not the local switch. */
  readonly globalMuted: boolean;
}

/** Explicit local toggle fields (what the user's microphone button owns). */
export interface ExplicitMuteToggle {
  readonly muted: boolean;
  readonly pending: boolean;
}

/** Read one field as a strict boolean; anything else is "not reported". */
export function readBooleanField(value: unknown): boolean | null {
  return value === true ? true : value === false ? false : null;
}

/**
 * Normalize a gateway `state` frame (or any snapshot) to this connection's
 * mute value. Field-name adapter: the Host contract uses top-level `muted`.
 * Returns null when the field is absent or not a boolean (old Host), which
 * callers treat as "keep local state" for backward compatibility.
 */
export function readConnectionMuted(frame: unknown): boolean | null {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return null;
  const record = frame as Record<string, unknown>;
  if (typeof record.type === 'string' && record.type !== 'state') return null;
  return readBooleanField(record.muted);
}

/**
 * Normalize a gateway `state` frame (or snapshot) to the three mute fields of
 * the two-layer Host contract. Returns null when none is a strict boolean (an
 * old Host), which callers treat as "keep local state".
 */
export function readConnectionMuteReport(frame: unknown): ServerMuteReport | null {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return null;
  const record = frame as Record<string, unknown>;
  if (typeof record.type === 'string' && record.type !== 'state') return null;
  const explicitMuted = readBooleanField(record.explicitMuted);
  const effectiveMuted = readBooleanField(record.muted);
  const globalMuted = readBooleanField(record.globalMuted);
  if (explicitMuted === null && effectiveMuted === null && globalMuted === null) return null;
  return { explicitMuted, effectiveMuted, globalMuted };
}

/** Apply an explicit local mute toggle; the caller sends the returned value. */
export function onLocalMuteChange(muted: boolean): ExplicitMuteToggle {
  const value = muted === true;
  return { muted: value, pending: value };
}

/**
 * Optimistically record a local explicit toggle on top of the reconciled
 * state. Only `muted`/`pending` change: the Host-reported effective gate and
 * global hint are preserved until the next state frame reports them, so an
 * optimistic unmute can never override the effective `muted` gate.
 */
export function applyLocalMuteChange(state: ConnectionMuteState, muted: boolean): ConnectionMuteState {
  const value = muted === true;
  // A redundant toggle to the already agreed value creates no pending expectation.
  if (value === state.muted && state.pending === null) return state;
  return { ...state, muted: value, pending: value };
}

/** Local uplink gate: explicit local mute OR Host effective mute (global layer folded in). */
export function isUplinkMuted(state: Pick<ConnectionMuteState, 'muted' | 'hostEffectiveMuted'>): boolean {
  return state.muted === true || state.hostEffectiveMuted === true;
}

/**
 * What to send when a new audio socket opens. Only an explicit local mute is
 * re-asserted (`muted:true`); `muted:false` is NEVER sent on open because on
 * older Hosts that would clear another connection's mute. Unmuting is only ever
 * sent as the direct result of the user's toggle.
 */
export function muteFrameForOpen(state: Pick<ConnectionMuteState, 'muted'>): { muted: true } | null {
  return state.muted === true ? { muted: true } : null;
}

/**
 * Fold a connection-scoped Host `state` report into local state.
 *  - `server === null` (old Host): unchanged.
 *  - New Host: `explicitMuted` drives the explicit switch/UI, `muted` is the
 *    effective uplink gate, `globalMuted` the visible Host-wide hint.
 *  - Older per-connection Host (only `muted`, or a plain boolean): `muted` is
 *    used as both the explicit and the effective value.
 *  - While a local toggle awaits confirmation, only a matching explicit value
 *    is accepted; a mismatching frame is a stale snapshot from before the
 *    toggle and is ignored in full (effective/global included).
 */
export function resolveConnectionMute(
  state: ConnectionMuteState,
  server: ServerMuteReport | boolean | null | undefined,
): ConnectionMuteState {
  if (server === null || server === undefined) return state;
  const report: ServerMuteReport = typeof server === 'boolean'
    ? { explicitMuted: server, effectiveMuted: server, globalMuted: null }
    : server;
  // New Host: explicitMuted. Older per-connection Host: only `muted`, then this
  // connection's own explicit value. Neither -> keep local state.
  const explicit = report.explicitMuted ?? report.effectiveMuted ?? null;
  if (explicit === null) return state;
  const effective = report.effectiveMuted ?? explicit;
  const globalMuted = report.globalMuted === true;
  const previousEffective = state.hostEffectiveMuted === true;
  const previousGlobal = state.globalMuted === true;
  if (state.pending !== null) {
    if (explicit !== state.pending) return state;
    // Confirmed: local desired explicit value already equals pending; clear only the flag.
    return { muted: state.muted, pending: null, hostEffectiveMuted: effective, globalMuted };
  }
  if (explicit === state.muted && effective === previousEffective && globalMuted === previousGlobal) return state;
  return { muted: explicit, pending: null, hostEffectiveMuted: effective, globalMuted };
}

/* -------------------------------------------------------------------------- */
/* Uplink source visibility (fix-mute-ux)                                      */
/* -------------------------------------------------------------------------- */

/** Gateway arbitration mode carried in a tailored `state` frame. */
export type UplinkMode = 'none' | 'single' | 'arbitrated';

/**
 * Connection-safe uplink source summary read from one `state` frame:
 * `connectionId` (this socket), `uplink.selectedConnectionId` and
 * `uplink.mode`. The gateway sends ONLY ids and the mode enum — never remote
 * addresses, auth kinds or device labels.
 */
export interface ConnectionUplinkReport {
  readonly connectionId: number;
  readonly selectedConnectionId: number | null;
  readonly mode: UplinkMode;
}

function readPositiveConnectionId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Strictly parse the uplink summary from a gateway `state` frame. Returns null
 * for older Hosts (no `uplink` / no numeric `connectionId`) and for malformed
 * values, which callers treat as "not reported" (keep the previous/unknown
 * display rather than inventing a source).
 */
export function readConnectionUplinkReport(frame: unknown): ConnectionUplinkReport | null {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return null;
  const record = frame as Record<string, unknown>;
  if (typeof record.type === 'string' && record.type !== 'state') return null;
  const connectionId = readPositiveConnectionId(record.connectionId);
  if (connectionId === null) return null;
  const uplink = record.uplink;
  if (typeof uplink !== 'object' || uplink === null || Array.isArray(uplink)) return null;
  const uplinkRecord = uplink as Record<string, unknown>;
  const mode = uplinkRecord.mode;
  if (mode !== 'none' && mode !== 'single' && mode !== 'arbitrated') return null;
  const rawSelected = uplinkRecord.selectedConnectionId;
  let selectedConnectionId: number | null = null;
  if (rawSelected !== null && rawSelected !== undefined) {
    selectedConnectionId = readPositiveConnectionId(rawSelected);
    if (selectedConnectionId === null) return null;
  }
  return { connectionId, selectedConnectionId, mode };
}

export type UplinkSourceRole = 'unknown' | 'pending' | 'none' | 'local' | 'other';

/**
 * Who currently feeds MOSS, from this client's point of view.
 *  - `unknown`: no uplink summary is available (audio socket not connected,
 *    reconnecting, or an older Host that does not report `uplink` yet);
 *  - `pending`: the Host accepted a connection and a source is expected, but
 *    no connection has been selected yet (mode != 'none' with no selected id,
 *    e.g. the first audio frame has not arrived);
 *  - `none`: nothing is selected because every connection is muted / no
 *    unmuted connection exists (mode === 'none');
 *  - `local`: this connection's microphone is the selected uplink source;
 *  - `other`: another connection is the selected source.
 */
export function uplinkSourceRole(
  connectionId: number | null,
  selectedConnectionId: number | null,
  mode: UplinkMode | null,
): UplinkSourceRole {
  if (connectionId === null || mode === null) return 'unknown';
  if (mode === 'none') return 'none';
  // L5: a non-'none' mode without a selected id is the brief moment after a
  // connection is accepted and before its first frame selects it. That is not
  // "no device is uplinking" and must be shown as waiting for the first frame.
  if (selectedConnectionId === null) return 'pending';
  return selectedConnectionId === connectionId ? 'local' : 'other';
}

/* -------------------------------------------------------------------------- */
/* Capture constraint verification (AEC / NS / AGC)                            */
/* -------------------------------------------------------------------------- */

/** Browser audio-processing constraints requested for microphone capture. */
export const CAPTURE_EFFECT_CONSTRAINTS = ['echoCancellation', 'noiseSuppression', 'autoGainControl'] as const;
export type CaptureEffectConstraint = (typeof CAPTURE_EFFECT_CONSTRAINTS)[number];
/** Verification of one effect: reported true / reported false / not reported at all. */
export type CaptureConstraintStatus = 'applied' | 'not-applied' | 'unknown';

/** The exact constraints sent to getUserMedia (and re-applied on a failed check). */
export const CAPTURE_AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  sampleRate: TARGET_INPUT_RATE,
  channelCount: 1,
} as const;

/** Raw values read back from `track.getSettings()`; null = the browser did not report it. */
export interface CaptureConstraintActual {
  readonly echoCancellation: boolean | null;
  readonly noiseSuppression: boolean | null;
  readonly autoGainControl: boolean | null;
  readonly sampleRate: number | null;
  readonly channelCount: number | null;
}

/** What the microphone really applied (exposed in the desktop snapshot for troubleshooting). */
export interface CaptureConstraintReport {
  readonly requested: typeof CAPTURE_AUDIO_CONSTRAINTS;
  readonly actual: CaptureConstraintActual;
  readonly status: Readonly<Record<CaptureEffectConstraint, CaptureConstraintStatus>>;
  /** True only when all three effects were explicitly reported as active. */
  readonly allApplied: boolean;
  /** True when `applyConstraints` was invoked once to retry an ineffective constraint. */
  readonly retried: boolean;
  /** Error text when `applyConstraints` itself failed; null otherwise. */
  readonly retryError: string | null;
}

function readFinitePositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function captureConstraintStatus(value: boolean | null): CaptureConstraintStatus {
  if (value === true) return 'applied';
  if (value === false) return 'not-applied';
  return 'unknown';
}

/**
 * Map the raw `track.getSettings()` result to a verification report.
 * `true` -> applied, `false` -> not-applied, absent/non-boolean -> unknown
 * (an old browser that does not report processing, never assumed effective).
 * Pure: callers pass the settings object plus retry bookkeeping.
 */
export function evaluateCaptureConstraints(
  rawSettings: unknown,
  retry?: { attempted?: boolean; error?: string | null },
): CaptureConstraintReport {
  const settings = isRecord(rawSettings) ? rawSettings : {};
  const actual: CaptureConstraintActual = {
    echoCancellation: readBooleanField(settings.echoCancellation),
    noiseSuppression: readBooleanField(settings.noiseSuppression),
    autoGainControl: readBooleanField(settings.autoGainControl),
    sampleRate: readFinitePositiveNumber(settings.sampleRate),
    channelCount: readFinitePositiveNumber(settings.channelCount),
  };
  const status: Record<CaptureEffectConstraint, CaptureConstraintStatus> = {
    echoCancellation: captureConstraintStatus(actual.echoCancellation),
    noiseSuppression: captureConstraintStatus(actual.noiseSuppression),
    autoGainControl: captureConstraintStatus(actual.autoGainControl),
  };
  const retryError = typeof retry?.error === 'string' && retry.error.length > 0 ? retry.error : null;
  return {
    requested: CAPTURE_AUDIO_CONSTRAINTS,
    actual,
    status,
    allApplied: CAPTURE_EFFECT_CONSTRAINTS.every((name) => status[name] === 'applied'),
    retried: retry?.attempted === true,
    retryError,
  };
}

/* -------------------------------------------------------------------------- */
/* Browser client                                                              */
/* -------------------------------------------------------------------------- */

export type AudioPhase = 'idle' | 'starting' | 'active' | 'reconnecting' | 'error';

export type AudioErrorCode =
  | 'unsupported'
  | 'insecure'
  | 'permission'
  | 'nodevice'
  | 'ticket'
  | 'socket'
  | 'capture'
  | 'playback'
  | 'unknown';

export interface AudioError {
  readonly code: AudioErrorCode;
  readonly detail?: string;
}

export interface DesktopAudioSnapshot {
  readonly phase: AudioPhase;
  readonly error: AudioError | null;
  /**
   * Explicit local mute switch (microphone button UI). Follows the Host's
   * `explicitMuted` only (legacy: `muted`), never the Host global layer alone.
   */
  readonly muted: boolean;
  /**
   * Host-reported effective uplink mute for this connection (`state.muted`,
   * global layer folded in). One half of the worklet gate with `muted`.
   */
  readonly hostEffectiveMuted: boolean;
  /** Host-reported global mute layer (`state.globalMuted`): drives the visible hint. */
  readonly globalMuted: boolean;
  /** Local PCM uplink gate: `muted || hostEffectiveMuted`. */
  readonly uplinkMuted: boolean;
  /** This audio socket's gateway connection id (`state.connectionId`); null before the first state frame. */
  readonly connectionId: number | null;
  /** Gateway-selected uplink source id (`state.uplink.selectedConnectionId`); null = none / not reported. */
  readonly selectedConnectionId: number | null;
  /** Gateway arbitration mode (`state.uplink.mode`); null = not reported by an older Host. */
  readonly uplinkMode: UplinkMode | null;
  /**
   * Actual microphone processing constraints read back after capture, or null
   * while no capture exists. Desktop diagnostics: the overlay renders a warning
   * whenever this is present and `allApplied` is false.
   */
  readonly captureConstraints: CaptureConstraintReport | null;
}

export interface DesktopAudioInterruptResult {
  /** Milliseconds of audio actually played for the interrupted run. */
  readonly playedMs: number;
}

export interface DesktopAudioStats {
  readonly sentFrames: number;
  readonly receivedChunks: number;
  readonly playedChunks: number;
  readonly playedRuns: number;
  readonly reconnectAttempts: number;
}

export interface DesktopAudioClient {
  getSnapshot(): DesktopAudioSnapshot;
  getStats(): DesktopAudioStats;
  subscribe(listener: () => void): () => void;
  /** Fetch a ticket, open the loopback WS, start playback + mic capture. Idempotent. */
  start(options?: { port?: number }): Promise<void>;
  /** Stop capture/playback, close the socket and cancel any reconnect. */
  stop(): void;
  /**
   * Explicit user mute toggle for THIS connection: updates the local uplink
   * gate immediately and sends `{type:'mute', muted}` on this client's audio WS
   * (a pending `muted:true` is re-asserted when a new socket opens; the local
   * gate applies immediately in any case). Never sends `muted:false` on open.
   */
  setMuted(muted: boolean): void;
  /** Flush playback, report actually-played ms, ask the Host to interrupt. */
  interrupt(): DesktopAudioInterruptResult;
  dispose(): void;
}

interface ChunkEntry extends PlaybackSpan {
  readonly runId: string;
  readonly turnId: string;
  readonly chunkId: string;
  readonly durationMs: number;
  source: AudioBufferSourceNode | null;
  cancelled: boolean;
  played: boolean;
}

interface RunState {
  readonly runId: string;
  readonly turnId: string;
  readonly chunks: Map<string, ChunkEntry>;
  /** True once a chunk with `last:true` was received (receipt only, NOT completion). */
  lastSeen: boolean;
  /** True only once `audioEnd` arrived from the gateway; gates `playedRun` (P2-4). */
  audioEnded: boolean;
  /**
   * H-1: true once a chunk carrying `scopeEnd:true` arrived (the last chunk of
   * a `response.audio.done` scope). Together with `audioEnded` it gates
   * `playedRun`: scopeEnd means "all audio of this scope was delivered", which
   * is what MOSS needs before it emits the assistant transcript.
   */
  allAudioSent: boolean;
  finished: boolean;
  /** M-4: audio of this run was dropped (queue overflow or audioEnd.dropped>0) — never claim playedRun. */
  tainted: boolean;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  const scope = globalThis as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  if (typeof scope.AudioContext === 'function') return scope.AudioContext;
  if (typeof scope.webkitAudioContext === 'function') return scope.webkitAudioContext;
  return null;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || 'Error';
  if (typeof error === 'string') return error;
  try {
    return String(error);
  } catch {
    return 'unknown';
  }
}

function errorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (isRecord(error) && typeof error.name === 'string') return error.name;
  return '';
}

function classifyCaptureError(error: unknown): AudioErrorCode {
  const name = errorName(error);
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'permission';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'nodevice';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'capture';
  if (isRecord(error) && (error.audioCode === 'unsupported' || error.audioCode === 'insecure')) return error.audioCode as AudioErrorCode;
  return 'capture';
}

export interface DesktopAudioOptions {
  api: VoiceApi;
  /** Port fallback when the gateway runtime has not reported its bound port. */
  port?: number;
  /** Optional transport factory seam for tests (defaults to global WebSocket). */
  createSocket?: (url: string, protocols: string[]) => WebSocket;
  /** Reconnect backoff base delay in ms (tests may shorten it). */
  reconnectBaseDelayMs?: number;
  /** Reconnect backoff ceiling in ms. */
  reconnectMaxDelayMs?: number;
  /** Maximum consecutive reconnect attempts before terminal fail. */
  maxReconnectAttempts?: number;
  /** Injectable random source in [0,1) used for backoff jitter (tests pass a fixed value). */
  random?: () => number;
}

export function createDesktopAudio(options: DesktopAudioOptions): DesktopAudioClient {
  const { api } = options;
  const listeners = new Set<() => void>();
  let snapshot: DesktopAudioSnapshot = {
    phase: 'idle',
    error: null,
    muted: false,
    hostEffectiveMuted: false,
    globalMuted: false,
    uplinkMuted: false,
    connectionId: null,
    selectedConnectionId: null,
    uplinkMode: null,
    captureConstraints: null,
  };
  let fallbackPort: number | null = typeof options.port === 'number' && Number.isInteger(options.port) && options.port > 0 ? options.port : null;
  const reconnectBaseDelayMs = typeof options.reconnectBaseDelayMs === 'number' && Number.isFinite(options.reconnectBaseDelayMs) && options.reconnectBaseDelayMs >= 0
    ? options.reconnectBaseDelayMs
    : RECONNECT_BASE_DELAY_MS;
  const reconnectMaxDelayMs = typeof options.reconnectMaxDelayMs === 'number' && Number.isFinite(options.reconnectMaxDelayMs) && options.reconnectMaxDelayMs > 0
    ? options.reconnectMaxDelayMs
    : RECONNECT_MAX_DELAY_MS;
  const maxReconnectAttempts = typeof options.maxReconnectAttempts === 'number' && Number.isInteger(options.maxReconnectAttempts) && options.maxReconnectAttempts >= 1
    ? options.maxReconnectAttempts
    : MAX_RECONNECT_ATTEMPTS;
  const randomFn = typeof options.random === 'function' ? options.random : Math.random;

  /** The user wants audio for the current live call (true between start and stop). */
  let running = false;
  /** Bumped by stop()/each connect attempt so late async work can bail out. */
  let generation = 0;
  /**
   * Two-layer mute state. `muted` is the explicit local switch (UI) with
   * `pendingMute` awaiting a matching Host `explicitMuted`; `hostEffectiveMuted`
   * is the Host's effective uplink gate (global layer folded in) and `globalMuted`
   * drives the visible global-mute hint. Gate = `muted || hostEffectiveMuted`.
   */
  let muted = false;
  let pendingMute: boolean | null = null;
  let hostEffectiveMuted = false;
  let globalMuted = false;
  /** Uplink source visibility from the latest connection-scoped `state` frame. */
  let connectionId: number | null = null;
  let selectedConnectionId: number | null = null;
  let uplinkMode: UplinkMode | null = null;
  let ws: WebSocket | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let micStream: MediaStream | null = null;
  let captureContext: AudioContext | null = null;
  let captureSource: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletUrl: string | null = null;
  let playbackContext: AudioContext | null = null;
  /** True only when the playback context is running and ready to schedule audio. */
  let playbackReady = false;
  /** Audio/audioEnd frames that arrived before playback was ready (replayed in order, P3-1). */
  const pendingPlaybackFrames: Array<Record<string, any>> = [];
  /** Aborts an in-flight `audio.ticket` RPC when the client stops/disposes (P3-5). */
  let ticketAbort: AbortController | null = null;
  let nextPlayTime = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  const builder = new UplinkFrameBuilder();
  const activeQueue: ChunkEntry[] = [];
  const runs = new Map<string, RunState>();
  const ignoredRuns = new Set<string>();
  /** Run ids whose `playedRun` was already sent (H-1: at most once per run id). */
  const completedRuns = new Set<string>();
  /** Run ids known to have lost audio (M-4): never send `playedRun` for them. */
  const taintedRuns = new Set<string>();
  const stats = { sentFrames: 0, receivedChunks: 0, playedChunks: 0, playedRuns: 0 };

  const publish = (patch: Partial<DesktopAudioSnapshot>): void => {
    const next: DesktopAudioSnapshot = { ...snapshot, ...patch };
    if (
      next.phase === snapshot.phase
      && next.error === snapshot.error
      && next.muted === snapshot.muted
      && next.hostEffectiveMuted === snapshot.hostEffectiveMuted
      && next.globalMuted === snapshot.globalMuted
      && next.uplinkMuted === snapshot.uplinkMuted
      && next.connectionId === snapshot.connectionId
      && next.selectedConnectionId === snapshot.selectedConnectionId
      && next.uplinkMode === snapshot.uplinkMode
      && next.captureConstraints === snapshot.captureConstraints
    ) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* a failing subscriber must not break audio */
      }
    }
  };

  const ignoreRun = (runId: string): void => {
    if (runId.length === 0) return;
    ignoredRuns.add(runId);
    while (ignoredRuns.size > IGNORED_RUN_MEMORY) {
      const oldest = ignoredRuns.values().next().value;
      if (typeof oldest !== 'string') break;
      ignoredRuns.delete(oldest);
    }
  };

  const rememberBounded = (set: Set<string>, runId: string): void => {
    if (runId.length === 0) return;
    set.delete(runId);
    set.add(runId);
    while (set.size > IGNORED_RUN_MEMORY) {
      const oldest = set.values().next().value;
      if (typeof oldest !== 'string') break;
      set.delete(oldest);
    }
  };

  /** M-4: mark a run as having lost audio; its pending playback continues but `playedRun` is suppressed. */
  const markTaintedRun = (runId: string): void => {
    if (runId.length === 0) return;
    rememberBounded(taintedRuns, runId);
    const existing = runs.get(runId);
    if (existing !== undefined) existing.tainted = true;
  };

  const sendControl = (frame: Record<string, unknown>): boolean => {
    const socket = ws;
    if (socket === null || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  };

  /** Publish the current two-layer mute state (explicit UI + effective gate + global hint). */
  const publishMute = (): void => {
    publish({
      muted,
      hostEffectiveMuted,
      globalMuted,
      uplinkMuted: muted || hostEffectiveMuted,
    });
  };

  /**
   * Fold the uplink source summary of a `state` frame for THIS audio socket.
   * Old Hosts omit `uplink` -> report is null -> keep whatever we had (the
   * overlay treats a missing mode as "not reported").
   */
  const applyServerUplink = (report: ReturnType<typeof readConnectionUplinkReport>): void => {
    if (report === null) return;
    if (connectionId === report.connectionId
      && selectedConnectionId === report.selectedConnectionId
      && uplinkMode === report.mode) return;
    connectionId = report.connectionId;
    selectedConnectionId = report.selectedConnectionId;
    uplinkMode = report.mode;
    publish({ connectionId, selectedConnectionId, uplinkMode });
  };

  /**
   * Fold a connection-scoped `state` report from THIS audio socket into local
   * state. Old Hosts omit the mute fields -> keep local state (backward compatible).
   */
  const applyServerMute = (report: ServerMuteReport | null): void => {
    if (report === null) return;
    const current: ConnectionMuteState = { muted, pending: pendingMute, hostEffectiveMuted, globalMuted };
    const next = resolveConnectionMute(current, report);
    if (next === current) return;
    const wasUplinkMuted = muted || hostEffectiveMuted;
    pendingMute = next.pending;
    muted = next.muted;
    hostEffectiveMuted = next.hostEffectiveMuted;
    globalMuted = next.globalMuted;
    // Closing the uplink gate (explicit OR Host effective/global layer) drops
    // any buffered partial frame so nothing captured before the gate leaks out.
    if ((muted || hostEffectiveMuted) && !wasUplinkMuted) builder.dropPending();
    publishMute();
  };

  const stopPlayback = (): void => {
    for (const entry of activeQueue.splice(0)) {
      entry.cancelled = true;
      const source = entry.source;
      entry.source = null;
      if (source !== null) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          /* already stopped */
        }
        try {
          source.disconnect();
        } catch {
          /* already disconnected */
        }
      }
    }
    nextPlayTime = 0;
    playbackReady = false;
    pendingPlaybackFrames.length = 0;
    for (const runId of [...runs.keys()]) {
      runs.delete(runId);
      ignoreRun(runId);
    }
  };

  const closePlaybackContext = (): void => {
    const context = playbackContext;
    playbackContext = null;
    playbackReady = false;
    pendingPlaybackFrames.length = 0;
    nextPlayTime = 0;
    if (context !== null) {
      try {
        const closing = context.close();
        if (closing !== undefined && typeof closing.catch === 'function') closing.catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
  };

  const stopCapture = (): void => {
    const node = workletNode;
    workletNode = null;
    if (node !== null) {
      try {
        node.port.onmessage = null;
        node.port.postMessage({ type: 'stop' });
      } catch {
        /* ignore */
      }
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    const source = captureSource;
    captureSource = null;
    if (source !== null) {
      try {
        source.disconnect();
      } catch {
        /* ignore */
      }
    }
    const stream = micStream;
    micStream = null;
    if (stream !== null) {
      try {
        for (const track of stream.getTracks()) track.stop();
      } catch {
        /* ignore */
      }
    }
    const context = captureContext;
    captureContext = null;
    if (context !== null) {
      try {
        const closing = context.close();
        if (closing !== undefined && typeof closing.catch === 'function') closing.catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    if (workletUrl !== null && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(workletUrl);
      } catch {
        /* ignore */
      }
    }
    workletUrl = null;
    builder.dropPending();
    if (snapshot.captureConstraints !== null) publish({ captureConstraints: null });
  };

  /** Close only the socket (used when reconnecting: mic/playback contexts stay warm). */
  const teardownSocket = (): void => {
    const socket = ws;
    ws = null;
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    // The uplink-source summary is connection-scoped: drop it with the socket.
    if (connectionId !== null || selectedConnectionId !== null || uplinkMode !== null) {
      connectionId = null;
      selectedConnectionId = null;
      uplinkMode = null;
      publish({ connectionId: null, selectedConnectionId: null, uplinkMode: null });
    }
    // A toggle still awaiting confirmation belonged to the dead connection; a
    // later open only re-asserts `muted:true` (never replays `muted:false`).
    pendingMute = null;
    pendingPlaybackFrames.length = 0;
    if (socket !== null) {
      try {
        socket.onopen = null;
        socket.onerror = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.close(1000, 'audio socket closed');
      } catch {
        /* ignore */
      }
    }
  };

  const teardownTransport = (): void => {
    abortTicket();
    teardownSocket();
    stopCapture();
    stopPlayback();
    closePlaybackContext();
  };

  /** Abort a pending `audio.ticket` RPC (stop/dispose/new attempt). */
  function abortTicket(): void {
    const controller = ticketAbort;
    ticketAbort = null;
    if (controller !== null) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
  }

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  /* ---------------------------- outbound audio --------------------------- */

  const sendFrame = (frame: { type: 'audio'; seq: number; data: string }): void => {
    const socket = ws;
    if (socket === null || socket.readyState !== WS_OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
      stats.sentFrames += 1;
    } catch {
      /* the close handler will reconnect */
    }
  };

  const handleWorkletMessage = (data: unknown): void => {
    if (!isRecord(data) || data.type !== 'pcm') return;
    // Two-layer uplink gate: local explicit mute OR Host effective mute (the
    // Host global layer is folded into hostEffectiveMuted).
    if (muted || hostEffectiveMuted) return;
    if (!(data.buffer instanceof ArrayBuffer)) return;
    const samples = new Int16Array(data.buffer);
    for (const frame of builder.push(samples)) sendFrame(frame);
  };

  /* ---------------------------- playback path ---------------------------- */

  const cleanupRun = (runId: string): void => {
    runs.delete(runId);
  };

  const maybeFinishRun = (run: RunState): void => {
    // P2-4/H-1 two-signal gating: `playedRun` requires either the non-terminal
    // `scopeEnd:true` on the last chunk of a `response.audio.done` scope ("all
    // audio of this scope was delivered" — MOSS is waiting for this receipt
    // before it emits the assistant transcript and `response.ended`) or the
    // true run-terminal `audioEnd`. A chunk flagged `last:true` merely records
    // that the sender marked the last chunk (`lastSeen`); it never triggers
    // `playedRun` on its own. In both cases every received chunk must have
    // really finished playing, and `playedRun` stays once per run id.
    if (run.finished || !(run.audioEnded || run.allAudioSent)) return;
    for (const entry of run.chunks.values()) {
      if (!entry.played) return;
    }
    run.finished = true;
    const runId = run.runId;
    const tainted = run.tainted || taintedRuns.has(runId);
    // H-1: finishing a run no longer permanently ignores its id. The same run
    // may continue with a new segment after a terminal; new audio re-opens it.
    // `playedRun` is sent at most once per run id and never for a tainted run.
    if (!tainted && !completedRuns.has(runId)) {
      const sent = sendControl({
        type: 'playedRun',
        runId,
        ...(run.turnId.length > 0 ? { turnId: run.turnId } : {}),
      });
      if (sent) {
        stats.playedRuns += 1;
        rememberBounded(completedRuns, runId);
      }
    }
    cleanupRun(run.runId);
  };

  const handleChunkEnded = (entry: ChunkEntry): void => {
    if (entry.cancelled || entry.played) return;
    // Natural `ended` event: the source node really finished rendering this
    // chunk. Only now is the `played` receipt allowed to go out.
    entry.played = true;
    const source = entry.source;
    entry.source = null;
    if (source !== null) {
      try {
        source.disconnect();
      } catch {
        /* ignore */
      }
    }
    const index = activeQueue.indexOf(entry);
    if (index >= 0) activeQueue.splice(index, 1);
    stats.playedChunks += 1;
    sendControl({ type: 'played', runId: entry.runId, turnId: entry.turnId, chunkId: entry.chunkId });
    const run = runs.get(entry.runId);
    if (run !== undefined) maybeFinishRun(run);
  };

  const handleAudioFrame = (frame: Record<string, any>): void => {
    const context = playbackContext;
    if (context === null || !playbackReady) {
      enqueuePlaybackFrame(frame);
      return;
    }
    const data = frame.data;
    const chunkId = typeof frame.chunkId === 'string' ? frame.chunkId : '';
    const runId = typeof frame.runId === 'string' && frame.runId.length > 0 ? frame.runId : '';
    if (typeof data !== 'string' || data.length === 0 || chunkId.length === 0 || runId.length === 0) return;
    if (ignoredRuns.has(runId)) return;
    const requestedRate = typeof frame.sampleRate === 'number' && Number.isFinite(frame.sampleRate) && frame.sampleRate > 0
      ? frame.sampleRate
      : 24000;
    const turnId = typeof frame.turnId === 'string' ? frame.turnId : '';
    const last = frame.last === true;
    const scopeEnd = frame.scopeEnd === true;
    let run = runs.get(runId);
    if (run === undefined) {
      // H-1: a run that already completed (audioEnd + playedRun sent) can be
      // re-opened by late continuation audio; playedRun stays once-per-run.
      run = { runId, turnId, chunks: new Map(), lastSeen: false, audioEnded: false, allAudioSent: false, finished: false, tainted: taintedRuns.has(runId) };
      runs.set(runId, run);
    }
    // H-1: scopeEnd rides on the last chunk of a `response.audio.done` scope.
    // Mark the run right away; `maybeFinishRun` still waits until every chunk
    // (including this one) has really finished playing. No audioEnd is needed
    // for this non-terminal signal.
    if (scopeEnd) {
      run.allAudioSent = true;
      // M-4 with two signals: the gateway may report on the scope-closing
      // frame how many chunks of this run it already dropped for this
      // connection. The true-terminal audioEnd (which traditionally carries
      // `dropped`) can arrive later, so the client must learn about the loss
      // NOW and never claim a whole-run playedRun for incomplete audio.
      const dropped = typeof frame.dropped === 'number' && Number.isFinite(frame.dropped) && frame.dropped > 0
        ? frame.dropped
        : 0;
      if (dropped > 0) {
        markTaintedRun(runId);
        run.tainted = true;
      }
    }
    // `chunkId` is unique per run segment; if a continuation segment reuses
    // ids after earlier chunks already finished playing, keep a distinct
    // internal key instead of dropping the new audio as a duplicate.
    let chunkKey = chunkId;
    let suffix = 1;
    while (run.chunks.has(chunkKey)) {
      const prior = run.chunks.get(chunkKey);
      if (prior !== undefined && !prior.played) return; // real duplicate still in flight
      suffix += 1;
      chunkKey = `${chunkId}#${suffix}`;
    }
    const bytes = decodeBase64(data);
    const sampleCount = Math.floor(bytes.length / 2);
    if (sampleCount === 0) {
      if (last) run.lastSeen = true;
      if (scopeEnd) maybeFinishRun(run);
      return;
    }
    const samples = pcm16BytesToFloat32(bytes.subarray(0, sampleCount * 2));
    let buffer: AudioBuffer;
    try {
      // Create the buffer at the FRAME's own sample rate (16/24/48 kHz). The
      // AudioBufferSourceNode resamples to the output device rate, keeping the
      // duration (and therefore timestamps/receipts) correct.
      buffer = context.createBuffer(1, samples.length, requestedRate);
      buffer.getChannelData(0).set(samples);
    } catch {
      if (scopeEnd) maybeFinishRun(run);
      return;
    }
    let source: AudioBufferSourceNode;
    try {
      source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
    } catch {
      if (scopeEnd) maybeFinishRun(run);
      return;
    }
    const durationSec = samples.length / requestedRate;
    const now = context.currentTime;
    const leadStart = now + PLAYBACK_LEAD_SECONDS;
    const startAt = Math.max(leadStart, nextPlayTime > now ? nextPlayTime : leadStart);
    const endAt = startAt + durationSec;
    const entry: ChunkEntry = {
      runId,
      turnId: turnId.length > 0 ? turnId : run.turnId,
      chunkId,
      durationMs: durationSec * 1000,
      startTime: startAt,
      endTime: endAt,
      source,
      cancelled: false,
      played: false,
    };
    run.chunks.set(chunkKey, entry);
    activeQueue.push(entry);
    nextPlayTime = endAt;
    source.onended = () => handleChunkEnded(entry);
    try {
      source.start(startAt);
    } catch {
      run.chunks.delete(chunkKey);
      const index = activeQueue.indexOf(entry);
      if (index >= 0) activeQueue.splice(index, 1);
      entry.cancelled = true;
      entry.source = null;
      try {
        source.disconnect();
      } catch {
        /* ignore */
      }
      if (scopeEnd) maybeFinishRun(run);
      return;
    }
    stats.receivedChunks += 1;
    // last:true is recorded only; completion is driven by `scopeEnd`/`audioEnd` (P2-4/H-1).
    if (last) run.lastSeen = true;
  };

  const handleAudioEnd = (frame: Record<string, any>): void => {
    const runId = typeof frame.runId === 'string' && frame.runId.length > 0 ? frame.runId : '';
    if (runId.length === 0 || ignoredRuns.has(runId)) return;
    // M-4: the gateway reports how many audio chunks of this run it had to
    // drop for this connection. Any drop taints the run: the chunks that did
    // arrive still play and still emit per-chunk `played`, but the client must
    // not claim the whole run was played (`playedRun`).
    const dropped = typeof frame.dropped === 'number' && Number.isFinite(frame.dropped) && frame.dropped > 0 ? frame.dropped : 0;
    if (dropped > 0) markTaintedRun(runId);
    let run = runs.get(runId);
    if (run === undefined) {
      run = { runId, turnId: '', chunks: new Map(), lastSeen: false, audioEnded: false, allAudioSent: false, finished: false, tainted: taintedRuns.has(runId) };
      runs.set(runId, run);
    }
    if (dropped > 0) run.tainted = true;
    run.audioEnded = true;
    // The true terminal implies all audio was delivered.
    run.allAudioSent = true;
    maybeFinishRun(run);
  };

  /** Buffer an audio/audioEnd frame until the playback context is ready (P3-1). */
  function enqueuePlaybackFrame(frame: Record<string, any>): void {
    if (pendingPlaybackFrames.length >= MAX_PENDING_PLAYBACK_FRAMES) {
      // Shed the oldest queued AUDIO frame first so audioEnd ordering survives.
      const index = pendingPlaybackFrames.findIndex((queued) => queued.type === 'audio');
      const dropped = pendingPlaybackFrames.splice(index >= 0 ? index : 0, 1)[0];
      // M-4: a shed audio frame taints its run so the later audioEnd cannot
      // produce a false `playedRun` for incomplete audio.
      if (dropped !== undefined && dropped.type === 'audio' && typeof dropped.runId === 'string' && dropped.runId.length > 0) {
        markTaintedRun(dropped.runId);
      }
    }
    pendingPlaybackFrames.push({ ...frame });
  }

  /** Replay buffered audio/audioEnd frames in arrival order once playback is ready. */
  const flushPendingPlaybackFrames = (): void => {
    if (!playbackReady) return;
    const queued = pendingPlaybackFrames.splice(0);
    for (const frame of queued) {
      if (frame.type === 'audio') handleAudioFrame(frame);
      else if (frame.type === 'audioEnd') handleAudioEnd(frame);
    }
  };

  const handleServerMessage = (data: unknown): void => {
    if (typeof data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') return;
    if (parsed.type === 'state') {
      // Per-connection mute sync: Host includes `explicitMuted` (this socket's
      // own WS flag), `muted` (effective uplink mute) and `globalMuted` for the
      // receiving socket. All absent -> old Host, keep local state.
      applyServerMute(readConnectionMuteReport(parsed));
      // Uplink source visibility: which connection id currently feeds MOSS.
      // Old Hosts omit `uplink` -> null -> keep the previous display.
      applyServerUplink(readConnectionUplinkReport(parsed));
      return;
    }
    if (parsed.type === 'audio' || parsed.type === 'audioEnd') {
      if (!playbackReady || playbackContext === null) {
        enqueuePlaybackFrame(parsed);
        return;
      }
      if (parsed.type === 'audio') handleAudioFrame(parsed);
      else handleAudioEnd(parsed);
    }
    // transcript / interaction / interactionResolved / pong / error are not
    // audio transport concerns (the UI state comes from the `state` frames
    // handled above for mute, and the RPC store for call status).
  };

  /* ------------------------------ capture -------------------------------- */

  const startCapture = async (gen: number): Promise<void> => {
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (mediaDevices === undefined || typeof mediaDevices.getUserMedia !== 'function') {
      throw Object.assign(new Error('getUserMedia is unavailable'), { name: 'NotSupportedError', audioCode: 'unsupported' });
    }
    if (typeof window !== 'undefined' && (window as unknown as { isSecureContext?: boolean }).isSecureContext === false) {
      throw Object.assign(new Error('a secure context is required'), { name: 'SecurityError', audioCode: 'insecure' });
    }
    const stream = await mediaDevices.getUserMedia({
      audio: { ...CAPTURE_AUDIO_CONSTRAINTS },
      video: false,
    });
    if (gen !== generation || !running) {
      try {
        for (const track of stream.getTracks()) track.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    micStream = stream;
    // Verify what the browser/device actually applied. Constraints such as
    // echoCancellation are best-effort in the spec and are often ignored
    // silently; a failure here must never kill capture, it is reported in the
    // snapshot so the overlay can warn the user explicitly.
    const audioTracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks();
    const track = audioTracks[0];
    const readSettings = (): unknown => {
      try {
        return track !== undefined && typeof track.getSettings === 'function' ? track.getSettings() : null;
      } catch {
        return null;
      }
    };
    let rawSettings = readSettings();
    let report = evaluateCaptureConstraints(rawSettings);
    if (!report.allApplied) {
      let attempted = false;
      let retryError: string | null = null;
      if (track !== undefined && typeof track.applyConstraints === 'function') {
        attempted = true;
        try {
          await track.applyConstraints({ ...CAPTURE_AUDIO_CONSTRAINTS });
        } catch (error) {
          retryError = describeError(error);
        }
        rawSettings = readSettings();
      }
      if (gen !== generation || !running) return;
      report = evaluateCaptureConstraints(rawSettings, { attempted, error: retryError });
    }
    if (gen !== generation || !running) return;
    publish({ captureConstraints: report });
    const Ctor = audioContextCtor();
    if (Ctor === null) throw new Error('AudioContext is unavailable');
    const context = new Ctor();
    captureContext = context;
    try {
      if (context.state === 'suspended' && typeof context.resume === 'function') {
        await context.resume();
      }
    } catch {
      /* checked below */
    }
    if (gen !== generation || !running) return;
    // P3-7: verify the capture context really resumed. A suspended/closed
    // context would keep the mic graph silent, so treat it as a capture error
    // (retryable until the reconnect budget is exhausted).
    if (context.state !== 'running') {
      throw Object.assign(new Error(`capture AudioContext is not running (state=${String(context.state)})`), {
        audioCode: 'capture',
      });
    }
    if (context.audioWorklet === undefined || typeof context.audioWorklet.addModule !== 'function') {
      throw new Error('AudioWorklet is unavailable');
    }
    if (workletUrl === null) {
      const blob = new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' });
      workletUrl = URL.createObjectURL(blob);
    }
    await context.audioWorklet.addModule(workletUrl);
    if (gen !== generation || !running) return;
    const source = context.createMediaStreamSource(stream);
    captureSource = source;
    const node = new AudioWorkletNode(context, WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    workletNode = node;
    node.port.onmessage = (event: MessageEvent) => handleWorkletMessage(event.data);
    source.connect(node);
    // The processor writes nothing to its output (silence); connecting it to
    // the destination keeps the graph pulling it in every browser.
    node.connect(context.destination);
  };

  /* ------------------------------ playback ------------------------------- */

  const startPlayback = async (gen: number): Promise<void> => {
    let context = playbackContext;
    if (context === null || context.state === 'closed') {
      const Ctor = audioContextCtor();
      if (Ctor === null) throw new Error('AudioContext is unavailable');
      context = new Ctor();
      playbackContext = context;
      playbackReady = false;
      nextPlayTime = 0;
    }
    try {
      if (typeof context.resume === 'function') await context.resume();
    } catch {
      /* checked below */
    }
    if (gen !== generation || !running) return;
    if (context.state !== 'running') {
      try {
        if (typeof context.resume === 'function') await context.resume();
      } catch {
        /* checked below */
      }
    }
    if (gen !== generation || !running) return;
    if (context.state !== 'running') {
      throw new Error(`AudioContext is ${String(context.state)} (autoplay is blocked until the page is interacted with)`);
    }
    playbackReady = true;
    flushPendingPlaybackFrames();
  };

  /* ------------------------------- socket -------------------------------- */

  /** Explicit auth rejection codes from the owner-only RPC / gateway close frames. */
  const isTerminalTicketCode = (code: unknown): boolean => {
    if (typeof code !== 'string' || code.length === 0) return false;
    return /(?:^|\/)(?:forbidden|unauthorized|invalid-token)$/u.test(code);
  };
  /** Only permission / unsupported / insecure are terminal capture failures (P1-2). */
  const isTerminalCaptureCode = (code: AudioErrorCode): boolean => code === 'permission' || code === 'unsupported' || code === 'insecure';

  /** Exponential backoff with ±RECONNECT_JITTER_RATIO jitter, capped at reconnectMaxDelayMs. */
  const backoffDelay = (attempt: number): number => {
    const exponent = Math.max(0, Math.min(attempt - 1, 30));
    const raw = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** exponent);
    const sample = randomFn();
    const jitter = typeof sample === 'number' && Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
    const factor = 1 - RECONNECT_JITTER_RATIO + 2 * RECONNECT_JITTER_RATIO * jitter;
    return Math.max(0, Math.round(raw * factor));
  };

  /**
   * Schedule another connection attempt (P1-2). Keeps the warm microphone
   * capture and playback AudioContext alive — only the dead socket and the
   * flushed playback queue are torn down here; `teardownTransport` is never
   * called from the reconnect loop. Transient failures (ticket RPC transport
   * errors, socket errors, retryable capture/playback errors) keep retrying
   * with exponential backoff + jitter until `maxReconnectAttempts`, after
   * which the client fails terminally with the last error code.
   */
  const scheduleReconnect = (gen: number, code: AudioErrorCode = 'socket', detail?: string): void => {
    if (gen !== generation || !running) return;
    if (reconnectAttempts >= maxReconnectAttempts) {
      fail(gen, code, detail);
      return;
    }
    if (reconnectTimer !== null) return;
    teardownSocket();
    stopPlayback();
    reconnectAttempts += 1;
    const delay = backoffDelay(reconnectAttempts);
    publish({ phase: 'reconnecting', error: null });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!running || gen !== generation) return;
      void connect(true);
    }, delay);
  };

  const openSocket = (port: number, ticket: string, gen: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      let established = false;
      let socket: WebSocket;
      try {
        const factory = options.createSocket;
        const url = `ws://127.0.0.1:${port}/audio`;
        const protocols = ['moss-concertante.v1', `ticket.${ticket}`];
        socket = typeof factory === 'function' ? factory(url, protocols) : new WebSocket(url, protocols);
      } catch (error) {
        reject(error);
        return;
      }
      ws = socket;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        reject(new Error('websocket open timed out'));
      }, 6000);
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        established = true;
        clearTimeout(timer);
        // Never send `muted:false` on open: on older Hosts that cleared other
        // connections' mute. Only re-assert an explicit local mute; explicit
        // unmute toggles while offline are dropped (a new connection starts
        // unmuted on the per-connection Host anyway).
        const opening = muteFrameForOpen({ muted });
        if (opening !== null) {
          pendingMute = opening.muted;
          sendControl({ type: 'mute', muted: opening.muted });
        } else {
          pendingMute = null;
        }
        // Application-level keepalive every 10 s (same cadence as Android).
        // The gateway answers with `pong`; ticket connections are exempt from
        // its token idle timeout, but the ping keeps liveness uniform.
        if (pingTimer !== null) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (ws === socket && socket.readyState === WS_OPEN) sendControl({ type: 'ping', t: Date.now() });
        }, PING_INTERVAL_MS);
        resolve();
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('websocket connection failed'));
      };
      socket.onclose = (event: CloseEvent) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(Object.assign(new Error(`websocket closed (${event.code})`), { closeCode: event.code }));
          return;
        }
        // Only an established connection that dropped unexpectedly triggers a
        // reconnect; a failed handshake is reported to connect()'s catch.
        if (established && ws === socket) {
          if (event.code === 4401 || event.code === 4403) {
            // Explicit authorization rejection: terminal (never retry forever).
            fail(gen, 'ticket', event.code === 4401 ? 'gateway rejected the audio ticket (unauthorized)' : 'gateway rejected the audio ticket (forbidden)');
            return;
          }
          scheduleReconnect(gen, 'socket', `websocket closed (${event.code})`);
        }
      };
      socket.onmessage = (event: MessageEvent) => {
        if (ws === socket) handleServerMessage(event.data);
      };
    });

  const fail = (gen: number, code: AudioErrorCode, detail?: string): void => {
    if (gen !== generation) return;
    running = false;
    clearReconnectTimer();
    teardownTransport();
    publish({ phase: 'error', error: { code, ...(detail !== undefined && detail.length > 0 ? { detail: detail.slice(0, 200) } : {}) } });
  };

  const connect = async (reconnecting: boolean): Promise<void> => {
    const gen = ++generation;
    abortTicket();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    ticketAbort = controller;
    publish(reconnecting ? { phase: 'reconnecting', error: null } : { phase: 'starting', error: null });
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (
      typeof media?.getUserMedia !== 'function'
      || (typeof options.createSocket !== 'function' && typeof globalThis.WebSocket !== 'function')
      || audioContextCtor() === null
      || typeof Blob !== 'function'
      || typeof URL === 'undefined'
      || typeof URL.createObjectURL !== 'function'
    ) {
      fail(gen, 'unsupported');
      return;
    }
    if (typeof window !== 'undefined' && (window as unknown as { isSecureContext?: boolean }).isSecureContext === false) {
      fail(gen, 'insecure');
      return;
    }
    // P3-1: create/resume the playback context BEFORE the WebSocket handshake
    // so the first audio frames can be scheduled immediately. Any frame that
    // still arrives before the context is ready is buffered and replayed in
    // arrival order (audio then audioEnd).
    try {
      await startPlayback(gen);
    } catch (error) {
      if (gen !== generation || !running) return;
      // Playback can be blocked by autoplay policy or a transiently closed
      // context: retry with backoff instead of failing terminally.
      scheduleReconnect(gen, 'playback', describeError(error));
      return;
    }
    if (gen !== generation || !running) return;
    let grant: AudioTicketGrant;
    try {
      const result = await api.audioTicket(controller?.signal);
      if (gen !== generation || !running) return;
      if (!result.ok) {
        if (isTerminalTicketCode(result.code)) {
          fail(gen, 'ticket', result.message);
        } else {
          scheduleReconnect(gen, 'ticket', result.message);
        }
        return;
      }
      grant = result.value;
    } catch (error) {
      if (gen !== generation || !running) return;
      scheduleReconnect(gen, 'ticket', describeError(error));
      return;
    }
    if (!running || gen !== generation) return;
    const port = typeof grant.port === 'number' && Number.isInteger(grant.port) && grant.port > 0 ? grant.port : fallbackPort;
    if (port === null) {
      scheduleReconnect(gen, 'socket', 'gateway port is unknown');
      return;
    }
    try {
      await openSocket(port, grant.ticket, gen);
    } catch (error) {
      if (gen !== generation || !running) return;
      const closeCode = isRecord(error) ? error.closeCode : undefined;
      if (closeCode === 4401 || closeCode === 4403) {
        fail(gen, 'ticket', 'gateway rejected the audio ticket');
        return;
      }
      scheduleReconnect(gen, 'socket', describeError(error));
      return;
    }
    if (gen !== generation || !running) return;
    // The socket may have dropped between the open event and this microtask;
    // in that case the close handler has already scheduled a reconnect.
    if (ws === null || ws.readyState !== WS_OPEN) return;
    // On reconnect the capture graph is usually still alive and is reused;
    // start it when missing or when its tracks ended.
    const captureAlive = micStream !== null
      && workletNode !== null
      && captureContext !== null
      && captureContext.state === 'running'
      && (typeof micStream.getAudioTracks === 'function' ? micStream.getAudioTracks() : micStream.getTracks())
        .some((track) => track.readyState === 'live');
    if (!captureAlive) {
      stopCapture();
      try {
        await startCapture(gen);
      } catch (error) {
        if (gen !== generation || !running) return;
        const code = classifyCaptureError(error);
        if (isTerminalCaptureCode(code)) fail(gen, code, describeError(error));
        else scheduleReconnect(gen, code, describeError(error));
        return;
      }
    }
    if (gen !== generation || !running) return;
    if (ws === null || ws.readyState !== WS_OPEN) return;
    reconnectAttempts = 0;
    publish({ phase: 'active', error: null });
  };

  return {
    getSnapshot: () => snapshot,
    getStats: () => ({ ...stats, reconnectAttempts }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async start(startOptions) {
      const requestedPort = startOptions?.port;
      if (typeof requestedPort === 'number' && Number.isInteger(requestedPort) && requestedPort > 0) fallbackPort = requestedPort;
      if (running) return;
      running = true;
      reconnectAttempts = 0;
      clearReconnectTimer();
      try {
        await connect(false);
      } catch (error) {
        const gen = generation;
        if (running && gen === generation) scheduleReconnect(gen, 'unknown', describeError(error));
      }
    },
    stop() {
      running = false;
      generation += 1;
      clearReconnectTimer();
      teardownTransport();
      builder.reset();
      muted = false;
      pendingMute = null;
      hostEffectiveMuted = false;
      globalMuted = false;
      if (
        snapshot.phase !== 'idle'
        || snapshot.error !== null
        || snapshot.muted !== false
        || snapshot.hostEffectiveMuted !== false
        || snapshot.globalMuted !== false
        || snapshot.uplinkMuted !== false
        || snapshot.captureConstraints !== null
      ) {
        publish({
          phase: 'idle',
          error: null,
          muted: false,
          hostEffectiveMuted: false,
          globalMuted: false,
          uplinkMuted: false,
          captureConstraints: null,
        });
      }
    },
    setMuted(next) {
      const value = next === true;
      if (muted === value) return;
      // Optimistic local toggle: only the explicit switch/pending changes; the
      // Host-reported effective gate and global layer stay in force until the
      // Host reports otherwise, so an optimistic unmute never opens the gate.
      const current: ConnectionMuteState = { muted, pending: pendingMute, hostEffectiveMuted, globalMuted };
      const state = applyLocalMuteChange(current, value);
      muted = state.muted;
      pendingMute = state.pending;
      hostEffectiveMuted = state.hostEffectiveMuted;
      globalMuted = state.globalMuted;
      if (muted) builder.dropPending();
      publishMute();
      // Only an explicit user toggle ever sends a mute frame. The local gate
      // already applies; if the socket is not open the toggle stays pending
      // (muted:true is re-asserted on open, muted:false is never sent on open).
      if (ws !== null && ws.readyState === WS_OPEN) sendControl({ type: 'mute', muted: value });
    },
    interrupt() {
      const context = playbackContext;
      const now = context !== null ? context.currentTime : 0;
      const rawLatency = context !== null ? (context as AudioContext & { outputLatency?: number }).outputLatency : undefined;
      const outputLatency = typeof rawLatency === 'number' && Number.isFinite(rawLatency) && rawLatency > 0 ? rawLatency : 0;
      // P2-3: only a run with a chunk that is audible RIGHT NOW
      // (startTime <= now < endTime) is eligible — never a future run, never a
      // run whose chunks already finished playing.
      const candidates = [...runs.values()]
        .filter((run) => !run.finished)
        .map((run) => ({ run, runId: run.runId, chunks: [...run.chunks.values()] as readonly PlaybackSpan[] }));
      const chosen = selectInterruptRun(candidates, now);
      // P3-7: subtract outputLatency so playedMs reflects what was heard.
      const playedMs = chosen !== undefined ? playedMsOfRunAtOutput(chosen.chunks, now, outputLatency) : 0;
      if (chosen !== undefined) {
        sendControl({
          type: 'interrupt',
          playedMs,
          runId: chosen.runId,
          ...(chosen.run.turnId.length > 0 ? { turnId: chosen.run.turnId } : {}),
        });
      } else {
        sendControl({ type: 'interrupt', playedMs: 0 });
      }
      stopPlayback();
      // stopPlayback() flushes the queue and marks playback "not ready" for the
      // reconnect path; an interrupt keeps the socket and AudioContext alive,
      // so new audio arriving afterwards must schedule immediately again.
      if (playbackContext !== null && playbackContext.state === 'running') playbackReady = true;
      return { playedMs };
    },
    dispose() {
      running = false;
      generation += 1;
      clearReconnectTimer();
      teardownTransport();
      builder.reset();
      pendingPlaybackFrames.length = 0;
      muted = false;
      pendingMute = null;
      hostEffectiveMuted = false;
      globalMuted = false;
      listeners.clear();
    },
  };
}
