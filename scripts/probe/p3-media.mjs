// P3 — media frame format: tagged-v1 vs raw PCM16 input, attach-time media fields, output audio format/sample rate.
import { join } from 'node:path';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, PROBE_USER } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P3', title: '媒体帧格式与采样率', sdkVersion: SDK_VERSION, startedAt: nowIso(), parts: {} };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const audioDir = join(OUT_DIR, 'audio');
const wav = (name) => loadWavPcm16(join(audioDir, `${name}.wav`));

async function connectAttach(client, attachFrame) {
  await connectWithRetry(client, {}, { delays: DELAYS, log: (x) => console.log('  connect', JSON.stringify(x)) });
  const a = await attach(client, attachFrame, 15000);
  console.log('  attached:', JSON.stringify(redact(a.frame ?? a, cfg.apiKey)).slice(0, 300));
  if (a.frame?.action !== 'session_attached') throw new Error(`attach failed: ${JSON.stringify(a).slice(0, 300)}`);
  return a.frame;
}

function summarizeTurn(client, fromEventIdx, fromBinIdx, streamInfo, waitMs, wall0) {
  const evs = client.events.slice(fromEventIdx).map((e) => ({ ms: e.ms, action: e.frame.action ?? e.frame.type ?? null, frame: redact(e.frame, cfg.apiKey) }));
  const bins = client.binary.slice(fromBinIdx);
  const sizes = {};
  for (const b of bins) sizes[b.size] = (sizes[b.size] ?? 0) + 1;
  const total = bins.reduce((a, b) => a + b.size, 0);
  const ctxs = evs.filter((e) => e.action === 'response.audio.context');
  const transcripts = evs.filter((e) => /transcript|input\.completed|response\.created|response\.ended|response\.done|session\.delegation|error/.test(e.action ?? '')).map((e) => ({ ms: e.ms, action: e.action, data: e.frame.data ?? null }));
  return {
    streamInfo, waitMs,
    eventCount: evs.length, events: evs,
    transcripts,
    binary: {
      chunkCount: bins.length, totalBytes: total, sizeHistogram: sizes,
      firstChunkAtMs: bins[0]?.ms ?? null, lastChunkAtMs: bins[bins.length - 1]?.ms ?? null,
      firstChunkHeadHex: bins[0]?.buf.subarray(0, 24).toString('hex') ?? null,
      lastChunkBytes: bins[bins.length - 1]?.size ?? null,
      impliedDurationMsAt48000: total / 2 / 48000 * 1000,
      impliedDurationMsAt24000: total / 2 / 24000 * 1000,
      impliedDurationMsAt16000: total / 2 / 16000 * 1000,
      contexts: ctxs.map((e) => ({ ms: e.ms, data: e.frame.data })),
      sendSpanMs: bins.length ? bins[bins.length - 1].ms - bins[0].ms : 0,
    },
  };
}

/** Stream TTS audio, wait for a terminal response event; returns summary. */
async function runTurn(client, pcm, { taggedV1, waitMsAfterStream = 16000, oneShotResponse = true }) {
  const fromEventIdx = client.events.length; const fromBinIdx = client.binary.length;
  const started = client.elapsed(); const wall0 = nowIso();
  const streamInfo = await streamPcm(client, pcm, { taggedV1, realtime: true, note: taggedV1 ? 'tagged-v1 20ms' : 'raw-pcm16 20ms' });
  const streamEnded = client.elapsed();
  let ended = null;
  try {
    ended = await client.waitFor((f) => ['response.ended', 'response.interrupted', 'response.done'].includes(f.action), waitMsAfterStream, { label: 'response.ended' });
  } catch (e) { ended = { timeout: true, error: e.message }; }
  await client.sleep(700);
  const summary = summarizeTurn(client, fromEventIdx, fromBinIdx, { ...streamInfo, pcmBytes: pcm.length, pcmDurationMs: pcm.length / 2 / 16000 * 1000, streamStartMs: started, streamEndedMs: streamEnded }, waitMsAfterStream, wall0);
  summary.terminal = ended?.frame ? { ms: ended.ms, action: ended.frame.action, data: ended.frame.data } : ended;
  return summary;
}

// ---------- Part A: attach-time extra media fields + media.mode action ack ----------
{
  const c = new ProbeClient('P3-attach-extras');
  const part = out.parts.attachExtras = { startedAt: nowIso(), note: 'attach_session 携带 media/binary_protocol 额外字段；再单独发 media.mode' };
  try {
    await connectAttach(c, { memory_scope: 'user', delegation: { type: 'client' }, media: { mode: 'binary_protocol', binary_protocol: 'tagged-v1' }, binary_protocol: 'tagged-v1' });
    await c.sleep(300);
    part.framesAfterAttach = c.events.map((e) => ({ ms: e.ms, frame: redact(e.frame, cfg.apiKey) }));
    c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    await c.sleep(1500);
    part.framesAfterMediaMode = c.events.slice(part.framesAfterAttach.length).map((e) => ({ ms: e.ms, frame: redact(e.frame, cfg.apiKey) }));
    part.closeAck = await closeSession(c, { timeoutMs: 5000 });
    console.log('[A] attach extras ok; media.mode response frames:', part.framesAfterMediaMode.length);
  } catch (e) { part.error = { message: e.message, httpStatus: e.httpStatus ?? null }; c.terminate(); console.log('[A] ERROR', e.message); }
  part.timeline = c.timeline; part.closeInfo = c.closeInfo; part.endedAt = nowIso();
}

// ---------- Part B: tagged-v1 input, default output then negotiated output rates ----------
{
  const c = new ProbeClient('P3-tagged-main');
  const part = out.parts.tagged = { startedAt: nowIso(), note: '官方示例流程：attach → media.mode tagged-v1 → session.update → mic_state → tagged-v1 PCM16 20ms 帧' };
  try {
    await connectAttach(c, { memory_scope: 'user', delegation: { type: 'client' } });
    c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    await c.sleep(250);
    c.sendJson({ action: 'session.update', session: { instructions: '你是一个语音测试助手。请用简短自然的中文回答。' } });
    part.sessionUpdated = redact(await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
    const ack = autoAckPlayback(c);
    c.sendJson({ action: 'mic_state', enabled: true });
    await c.sleep(250);
    console.log('[B] turn1 default output rate…');
    part.turn1_default = await runTurn(c, wav('p3_hello'), { taggedV1: true, waitMsAfterStream: 18000 });
    console.log('    turn1 chunks:', part.turn1_default.binary.chunkCount, 'bytes:', part.turn1_default.binary.totalBytes, 'sizes:', JSON.stringify(part.turn1_default.binary.sizeHistogram), 'terminal:', part.turn1_default.terminal?.action);
    await c.sleep(1000);

    // Negotiate 24 kHz output and speak again.
    c.sendJson({ action: 'media.configure', profile: 'standard', output_audio: { format: 'pcm16', sample_rate: 24000 }, input_audio: { format: 'pcm16' }, playback: 'client' });
    const mc24 = await c.waitEvent('media.configured', 4000).catch((e) => ({ error: e.message }));
    part.mediaConfigure24000 = redact(mc24, cfg.apiKey);
    console.log('[B] media.configure(24000):', JSON.stringify(part.mediaConfigure24000?.frame?.data?.output_audio ?? part.mediaConfigure24000).slice(0, 220));
    await c.sleep(500);
    console.log('[B] turn2 negotiated 24k output…');
    part.turn2_negotiated24k = await runTurn(c, wav('p3_short'), { taggedV1: true, waitMsAfterStream: 18000 });
    console.log('    turn2 chunks:', part.turn2_negotiated24k.binary.chunkCount, 'bytes:', part.turn2_negotiated24k.binary.totalBytes, 'sizes:', JSON.stringify(part.turn2_negotiated24k.binary.sizeHistogram), 'terminal:', part.turn2_negotiated24k.terminal?.action);
    await c.sleep(800);

    // Negotiate 16 kHz output (ack only).
    c.sendJson({ action: 'media.configure', profile: 'standard', output_audio: { format: 'pcm16', sample_rate: 16000 }, input_audio: { format: 'pcm16' }, playback: 'client' });
    const mc16 = await c.waitEvent('media.configured', 4000).catch((e) => ({ error: e.message }));
    part.mediaConfigure16000 = redact(mc16, cfg.apiKey);
    console.log('[B] media.configure(16000) output_audio:', JSON.stringify(part.mediaConfigure16000?.frame?.data?.output_audio ?? part.mediaConfigure16000).slice(0, 220));
    await c.sleep(300);
    part.playbackAcksSent = ack.sent.length;
    part.pendingContexts = ack.pending.length;
    part.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
    part.closeInfo = c.closeInfo;
    ack.stop();
  } catch (e) { part.error = { message: e.message, httpStatus: e.httpStatus ?? null }; c.terminate(); console.log('[B] ERROR', e.message); }
  part.timeline = c.timeline; part.binaryHeadSample = c.binary.slice(0, 3).map((b) => ({ ms: b.ms, size: b.size, headHex: b.buf.subarray(0, 24).toString('hex') })); part.endedAt = nowIso();
}

// ---------- Part C: RTA-style raw PCM16 input (no tag byte) ----------
{
  const c = new ProbeClient('P3-raw-pcm16');
  const part = out.parts.rawPcm16 = { startedAt: nowIso(), note: 'RTA 风格：不启用 tagged-v1，直接发 raw PCM16 640B/20ms 帧；先默认，若无响应再 media.configure(48000) 重试' };
  try {
    await connectAttach(c, { memory_scope: 'user', delegation: { type: 'client' } });
    c.sendJson({ action: 'session.update', session: { instructions: '你是一个语音测试助手。请用简短自然的中文回答。' } });
    part.sessionUpdated = redact(await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message })), cfg.apiKey);
    const ack = autoAckPlayback(c);
    c.sendJson({ action: 'mic_state', enabled: true });
    await c.sleep(250);
    console.log('[C] raw PCM16, default mode…');
    part.attempt1_rawDefault = await runTurn(c, wav('p3_short'), { taggedV1: false, waitMsAfterStream: 12000 });
    console.log('    attempt1 terminal:', part.attempt1_rawDefault.terminal?.action ?? JSON.stringify(part.attempt1_rawDefault.terminal)?.slice(0, 80), 'transcripts:', part.attempt1_rawDefault.transcripts.map((t) => t.action).join(','));
    const gotReply1 = ['response.ended', 'response.done'].includes(part.attempt1_rawDefault.terminal?.action);
    if (!gotReply1) {
      c.sendJson({ action: 'media.configure', profile: 'standard', output_audio: { format: 'pcm16', sample_rate: 48000 }, input_audio: { format: 'pcm16' }, playback: 'client' });
      part.mediaConfigure = redact(await c.waitEvent('media.configured', 4000).catch((e) => ({ error: e.message })), cfg.apiKey);
      await c.sleep(500);
      console.log('[C] raw PCM16 after media.configure(48000)…');
      part.attempt2_rawAfterMediaConfigure = await runTurn(c, wav('p3_short'), { taggedV1: false, waitMsAfterStream: 14000 });
      console.log('    attempt2 terminal:', part.attempt2_rawAfterMediaConfigure.terminal?.action ?? JSON.stringify(part.attempt2_rawAfterMediaConfigure.terminal)?.slice(0, 80));
    }
    part.playbackAcksSent = ack.sent.length;
    part.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
    part.closeInfo = c.closeInfo;
    ack.stop();
  } catch (e) { part.error = { message: e.message, httpStatus: e.httpStatus ?? null }; c.terminate(); console.log('[C] ERROR', e.message); }
  part.timeline = c.timeline; part.endedAt = nowIso();
}

out.endedAt = nowIso();
out.artifact = saveArtifact('p3-media', out);
console.log('saved', out.artifact);
process.exit(0);
