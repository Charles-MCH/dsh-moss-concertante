// P4 — foreground function tools full flow with real speech: register echo → model call → function_call_output → conversation.item.created echo → response.create{call_ids} → continuation.
import { join } from 'node:path';
import { ProbeClient, attach, closeSession, connectWithRetry, autoAckPlayback, streamPcm, loadWavPcm16, saveArtifact, nowIso, SDK_VERSION, getConfig, redact, OUT_DIR, previewString } from './lib.mjs';

const cfg = getConfig();
const out = { probe: 'P4', title: '前台 function tools 全流程', sdkVersion: SDK_VERSION, startedAt: nowIso() };
const DELAYS = [1500, 2500, 4500, 8000, 15000, 20000, 30000];
const c = new ProbeClient('P4');
const echoTool = { type: 'function', name: 'echo', description: '回声测试工具：原样返回传入的文本', parameters: { type: 'object', properties: { text: { type: 'string', description: '要回显的文本' } }, required: ['text'] } };
const instructions = '你是一个语音测试助手。当用户说“测试工具”时，你必须调用 echo 工具，把用户要复述的文本放进参数 text。调用完成后，用一句话复述工具返回的结果，例如告知用户 echo 返回了什么。';

const log = (s) => console.log(`[${c.elapsed()}ms] ${s}`);
let printing = -1;
function printNewEvents() {
  for (let i = printing + 1; i < c.events.length; i++) {
    const f = c.events[i].frame; const d = f.data ?? {};
    if (!['input.transcript.updated', 'output.transcript.updated', 'response.audio.context'].includes(f.action)) {
      let extra = '';
      if (f.action === 'response.function_call_arguments.done') extra = ` call_id=${d.call_id} name=${d.name} arguments=${JSON.stringify(d.arguments)}`;
      else if (f.action === 'response.done') extra = ` status=${d.response?.status} output=${JSON.stringify((d.response?.output ?? []).map((x) => ({ type: x.type, name: x.name, call_id: x.call_id, status: x.status })))}`;
      else if (f.action === 'conversation.item.created') extra = ` item=${JSON.stringify(d.item)}`;
      else if (f.action === 'session.updated') extra = ` ${JSON.stringify(d)}`;
      else if (f.action === 'error') extra = ` ${JSON.stringify(d)}`;
      else if (['response.created', 'response.audio.started', 'response.audio.done', 'response.ended', 'response.interrupted'].includes(f.action)) extra = ` ${JSON.stringify(d).slice(0, 200)}`;
      else if (/transcript|input\.completed/.test(f.action ?? '')) extra = ` text=${JSON.stringify((d.text ?? '').slice(0, 160))} outcome=${d.outcome ?? ''} turn=${d.turn ?? d.turn_id ?? ''}`;
      log(`<- ${f.action}${extra}`);
    } else if (/transcript|input\.completed/.test(f.action ?? '')) {
      log(`<- ${f.action} text=${JSON.stringify((d.text ?? '').slice(0, 160))} outcome=${d.outcome ?? ''} turn=${d.turn ?? ''}`);
    }
  }
  printing = c.events.length - 1;
}

function findToolCall() {
  for (let i = 0; i < c.events.length; i++) {
    const e = c.events[i]; const f = e.frame; const d = f.data ?? {};
    if (f.action === 'response.function_call_arguments.done' && d.name === 'echo') {
      return { source: 'response.function_call_arguments.done', ms: e.ms, call_id: d.call_id, name: d.name, arguments: d.arguments, frame: f };
    }
    if (f.action === 'response.done') {
      for (const o of d.response?.output ?? []) if (o.type === 'function_call' && o.name === 'echo') {
        return { source: 'response.done.response.output[]', ms: e.ms, call_id: o.call_id, name: o.name, arguments: o.arguments, frame: f };
      }
    }
  }
  return null;
}

try {
  await connectWithRetry(c, {}, { delays: DELAYS, log: (x) => console.log('connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = redact(a.frame ?? a, cfg.apiKey);
  if (a.frame?.action !== 'session_attached') throw new Error('attach failed');
  c.sendJson({ action: 'media.mode', binary_protocol: 'tagged-v1' });
  await c.sleep(200);
  const sentUpdate = { action: 'session.update', session: { instructions, tools: [echoTool] } };
  out.sessionUpdateSent = { instructions: previewString(instructions, 300), tools: [echoTool] };
  c.sendJson(sentUpdate);
  const su = await c.waitEvent('session.updated', 6000).catch((e) => ({ error: e.message }));
  out.sessionUpdated = redact(su, cfg.apiKey);
  await c.sleep(250);

  const ack = autoAckPlayback(c);
  c.sendJson({ action: 'mic_state', enabled: true });
  await c.sleep(250);

  const pcm = loadWavPcm16(join(OUT_DIR, 'audio', 'p4_tool.wav'));
  out.audioInput = { fixture: 'out/audio/p4_tool.wav', text: '测试工具，请调用 echo 工具，把你好世界作为文本参数。', pcmBytes: pcm.length, durationMs: pcm.length / 2 / 16000 * 1000, framing: 'tagged-v1: [0x00][640B s16le mono 16k 20ms]' };
  log('streaming speech…');
  const streamStartMs = c.elapsed();
  const st = await streamPcm(c, pcm, { taggedV1: true, realtime: true });
  out.audioInput.stream = { ...st, startMs: streamStartMs, endMs: c.elapsed() };
  log(`stream done frames=${st.framesSent}; waiting for tool call`);
  printing = -1;

  // Wait for the model to call echo (print events while polling).
  let call = null;
  const deadline = c.elapsed() + 28000;
  while (c.elapsed() < deadline) {
    printNewEvents();
    call = findToolCall();
    if (call) break;
    if (!c.ws || c.ws.readyState !== 1) break;
    await c.sleep(60);
  }
  out.toolCall = call ? { ...call, frame: redact(call.frame, cfg.apiKey) } : null;
  if (call) {
    log(`TOOL CALL detected via ${call.source}: call_id=${call.call_id} arguments=${call.arguments}`);
    let parsedArgs = null; try { parsedArgs = JSON.parse(call.arguments || '{}'); } catch {}
    const echoValue = parsedArgs && typeof parsedArgs.text === 'string' ? parsedArgs.text : call.arguments;
    const outputString = JSON.stringify({ ok: true, echo: echoValue, source: 'm0-probe-echo' });
    const callId = call.call_id;

    // Step 3: function_call_output item.
    const itemCreate = { action: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: outputString } };
    out.functionCallOutput = { sentAt: nowIso(), sentMs: c.elapsed(), frame: itemCreate };
    c.sendJson(itemCreate);
    let created = null;
    try {
      created = await c.waitFor((f) => f.action === 'conversation.item.created' && (f.data?.item?.type === 'function_call_output' || f.data?.item?.call_id === callId || f.data?.item?.type === 'function_call'), 8000, { label: 'conversation.item.created(function_call_output)' });
      out.itemCreatedForOutput = { ms: created.ms, t: created.t, frame: redact(created.frame, cfg.apiKey), matched: created.frame?.data?.item?.type === 'function_call_output' && created.frame?.data?.item?.call_id === callId };
    } catch (e) {
      out.itemCreatedForOutput = { timeout: true, error: e.message };
    }
    printNewEvents();
    // Also list every conversation.item.created seen since the tool call (including echoes of function_call items).
    out.itemCreatedEvents = c.events.filter((e) => e.frame.action === 'conversation.item.created').map((e) => ({ ms: e.ms, frame: redact(e.frame, cfg.apiKey) }));

    if (out.itemCreatedForOutput.matched) {
      // Step 4: continue response only after the output item was echoed with matching call_id.
      const origRunId = call.frame?.data?.response_id ?? call.frame?.data?.response?.id ?? null;
      out.toolCallRunId = origRunId;
      const responseCreate = { action: 'response.create', response: { call_ids: [callId] } };
      out.responseCreate = { sentAt: nowIso(), sentMs: c.elapsed(), frame: responseCreate };
      const idx0 = c.events.length;
      c.sendJson(responseCreate);
      // Observed server behaviour: the continuation arrives under the SAME run_id/turn_id a few seconds later as
      // fresh output.transcript.updated / audio events. Wait a fixed observation window, then analyse everything.
      const windowMs = 15000;
      await c.sleep(windowMs);
      out.continuationObservationWindowMs = windowMs;
      const after = c.events.slice(idx0);
      const contTranscripts = after.filter((e) => ['output.transcript.updated', 'output.transcript.done'].includes(e.frame.action) && e.ms > out.responseCreate.sentMs);
      const contEnded = [...after].reverse().find((e) => e.frame.action === 'response.ended' || e.frame.action === 'response.done');
      out.continuation = {
        transcripts: contTranscripts.map((e) => ({ ms: e.ms, action: e.frame.action, text: e.frame.data?.text, run_id: e.frame.data?.run_id, turn_id: e.frame.data?.turn_id })),
        terminal: contEnded ? { ms: contEnded.ms, action: contEnded.frame.action, data: redact(contEnded.frame.data, cfg.apiKey) } : null,
        firstTranscriptDelayAfterResponseCreateMs: contTranscripts.length ? contTranscripts[0].ms - out.responseCreate.sentMs : null,
        sameRunIdAsToolCall: contTranscripts.length ? contTranscripts.some((e) => e.frame.data?.run_id === origRunId) : null,
      };
      out.continuationEventsAfterResponseCreate = after.map((e) => ({ ms: e.ms, action: e.frame.action, data: e.frame.data ?? null })).map((e) => e.action === 'response.audio.context' ? null : e).filter(Boolean);
      printNewEvents();
    } else {
      out.continuationSkipped = 'no matching conversation.item.created(function_call_output) observed; did not send response.create';
    }
  } else {
    out.toolCallMissing = true;
    log('no tool call observed after audio; trying text item input');
    printNewEvents();
    // Fallback: text user message via conversation.item.create.
    const textItem = { action: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '测试工具' }] } };
    out.textFallback = { sentAt: nowIso(), sentMs: c.elapsed(), sent: textItem };
    const before = c.events.length;
    c.sendJson(textItem);
    await c.sleep(2500);
    printNewEvents();
    const textFrames = c.events.slice(before).map((e) => ({ ms: e.ms, frame: redact(e.frame, cfg.apiKey) }));
    out.textFallback.framesAfterSend = textFrames;
    const gotItem = textFrames.some((e) => e.frame.action === 'conversation.item.created');
    const gotError = textFrames.some((e) => e.frame.action === 'error');
    if (gotItem && !gotError) {
      out.textFallback.followupResponseCreate = { action: 'response.create', response: {} };
      c.sendJson({ action: 'response.create', response: {} });
      await c.sleep(8000);
      printNewEvents();
      out.textFallback.framesAfterResponseCreate = c.events.slice(before + textFrames.length).map((e) => ({ ms: e.ms, frame: redact(e.frame, cfg.apiKey) }));
      const call2 = findToolCall();
      out.textFallback.toolCallFound = call2 ? { ...call2, frame: redact(call2.frame, cfg.apiKey) } : null;
    }
  }
  await c.sleep(500);
  printNewEvents();
  out.binarySummary = { chunkCount: c.binary.length, totalBytes: c.binary.reduce((a, b) => a + b.size, 0), contexts: ack.contexts.length, pendingContexts: ack.pending.length, playbackAcksSent: ack.sent.length };
  out.finalEvents = c.events.map((e) => ({ ms: e.ms, action: e.frame.action ?? e.frame.type ?? null, data: e.frame.data ?? null })).map((e) => e.action === 'response.audio.context' ? null : e).filter(Boolean);
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
  ack.stop();
} catch (e) {
  out.error = { message: e.message, stack: e.stack?.split('\n').slice(0, 3).join(' | ') };
  console.log('P4 ERROR', e.message);
  c.terminate();
}
out.timeline = c.timeline;
out.endedAt = nowIso();
out.artifact = saveArtifact('p4-function-tools', out);
console.log('saved', out.artifact);
process.exit(0);
