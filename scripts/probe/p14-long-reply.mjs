// P14 — Long TTS reply: how many `response.audio.done` frames arrive within ONE run_id,
// and does audio keep arriving after an `audio.done` (multi-segment TTS) before the
// single `response.ended`?
//
// Why: H-1 review finding. The Host used to treat every `response.audio.done` as the
// end of the run (`last:true` -> gateway `audioEnd`), so clients permanently ignored
// the rest of the same run. Existing real-service artifacts (P12/P12b/P13b) only
// contain SHORT replies where a run had exactly one `audio.done`. This probe asks the
// model for a deliberately long answer (>=500 Chinese characters) and records the
// exact ordering of response.created / audio.started / audio.context / binary chunks /
// audio.done / response.ended per run_id.
//
// Method: single connection, sequential; API key is read from repo-root .env at runtime
// by lib.mjs and every saved/logged frame is passed through redact(). The long reply is
// requested through the proven standalone spoken-commentary channel (P13b: an
// `session.commentary.append` WITHOUT delegation_id triggers a spoken response) with
// session instructions asking for a detailed 500+ character answer.
//
// Run: node scripts/probe/p14-long-reply.mjs   (can take up to ~4 minutes)
import {
  ProbeClient,
  attach,
  autoAckPlayback,
  closeSession,
  connectWithRetry,
  getConfig,
  makeEventId,
  nowIso,
  previewString,
  redact,
  saveArtifact,
  summarizeOutbound,
  SDK_VERSION,
} from './lib.mjs';

const cfg = getConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT_MS = Number.parseInt(process.env.P14_MAX_WAIT_MS || '210000', 10) || 210000;
const QUIET_AFTER_ENDED_MS = 4000;
const NO_RESPONSE_WAIT_MS = 45000;

const QUESTION =
  '请非常详细地解释量子计算的基本原理，必须逐一讲清楚：量子比特与经典比特的区别、叠加态、量子纠缠、量子门、测量坍缩，以及至少两种量子算法（例如 Shor 算法和 Grover 算法）。回答要求内容完整、不少于500个汉字，不要省略，不要只给概括。';
const INSTRUCTIONS =
  '你是语音助手。回答问题时必须非常详尽、完整，逐点展开解释，至少说出500个汉字；不能只回答一两句话，也不能以“已经解释完了”之类的空话代替正文。';

const out = {
  probe: 'P14',
  title: '长回复 TTS：同一 run_id 内的 response.audio.done 次数、段末之后的音频/上下文/started 与 response.ended 时序',
  sdkVersion: SDK_VERSION,
  startedAt: nowIso(),
  maxWaitMs: MAX_WAIT_MS,
  question: QUESTION,
  instructions: INSTRUCTIONS,
  steps: [],
  runs: [],
  summary: null,
};
const c = new ProbeClient('P14-long-reply');

function log(...args) {
  console.log('[P14]', ...args);
}

/** Text preview of a transcript-like frame for the artifact (redacted, bounded). */
function textOf(frame) {
  const d = frame?.data;
  if (d && typeof d.text === 'string') return previewString(redact(d.text, cfg.apiKey), 160);
  return undefined;
}

let playback = null;
try {
  await connectWithRetry(c, {}, { delays: [5000, 10000, 15000, 20000, 30000], log: (x) => log('connect', JSON.stringify(x)) });
  const a = await attach(c, { memory_scope: 'user', delegation: { type: 'client' } }, 15000);
  out.attachResult = a.frame ? redact(a.frame, cfg.apiKey) : a;
  if (a.frame?.action !== 'session_attached') throw new Error(`attach failed: ${JSON.stringify(a).slice(0, 300)}`);
  log('attached session', a.frame?.data?.session_id);

  // Acknowledge downstream audio like the official demo (keeps the service flow realistic).
  playback = autoAckPlayback(c);

  // 1) Instructions: ask for a long, detailed spoken answer.
  const updatedWaiter = c.waitFor((f) => f?.action === 'session.updated' || f?.action === 'error', 8000, { label: 'session.updated' }).catch((e) => ({ error: e.message }));
  const updateFrame = { action: 'session.update', session: { instructions: INSTRUCTIONS } };
  c.sendJson(updateFrame, 'P14: long-answer instructions');
  const updated = await updatedWaiter;
  out.steps.push({ id: 'session_update', sent: summarizeOutbound(updateFrame), reply: redact(updated?.frame ?? updated, cfg.apiKey), ms: updated?.ms ?? null });
  log('session.updated', JSON.stringify(redact(updated?.frame ?? updated, cfg.apiKey)).slice(0, 300));
  await sleep(400);

  // 2) Trigger one spoken response through the standalone commentary channel (no delegation_id).
  const markEvents = c.events.length;
  const markBinary = c.binary.length;
  const markTimeline = c.timeline.length;
  const triggerMs = c.elapsed();
  const commentary = { action: 'session.commentary.append', event_id: makeEventId(), content: QUESTION, status: 'in_progress' };
  const ackPromise = c.waitFor((f) => f?.action === 'session.commentary.appended' || f?.action === 'error', 10000, { label: 'commentary ack' }).catch((e) => ({ error: e.message }));
  c.sendJson(commentary, 'P14: long spoken question');
  const ack = await ackPromise;
  out.steps.push({ id: 'standalone_commentary', sent: summarizeOutbound(commentary), reply: redact(ack?.frame ?? ack, cfg.apiKey), ms: ack?.ms ?? null });
  log('commentary ack', JSON.stringify(redact(ack?.frame ?? ack, cfg.apiKey)).slice(0, 300));
  if (ack?.frame?.action === 'error') throw new Error(`standalone commentary rejected: ${JSON.stringify(ack.frame).slice(0, 300)}`);

  // 3) Observe until the spoken run really ends (or a generous timeout).
  const waitStarted = Date.now();
  let lastEventCount = c.events.length + c.binary.length;
  let quietSince = Date.now();
  let sawResponse = false;
  while (Date.now() - waitStarted < MAX_WAIT_MS) {
    if (c.closeInfo) break;
    const count = c.events.length + c.binary.length;
    if (count !== lastEventCount) {
      lastEventCount = count;
      quietSince = Date.now();
    }
    const newEvents = c.events.slice(markEvents);
    const created = newEvents.filter((e) => e.frame?.action === 'response.created');
    const ended = newEvents.filter((e) => e.frame?.action === 'response.ended');
    if (created.length > 0) sawResponse = true;
    if (ended.length > 0 && Date.now() - quietSince >= QUIET_AFTER_ENDED_MS) break;
    if (!sawResponse && Date.now() - waitStarted >= NO_RESPONSE_WAIT_MS) break;
    if (sawResponse && ended.length === 0 && Date.now() - quietSince >= 45000) break;
    await sleep(120);
  }
  log('observation window finished after', Date.now() - waitStarted, 'ms; events:', c.events.length - markEvents, 'binary:', c.binary.length - markBinary);

  // 4) Analyse the run(s) from the recorded frames.
  const newEvents = c.events.slice(markEvents);
  const createdEvents = newEvents.filter((e) => e.frame?.action === 'response.created');
  const runIds = [];
  for (const e of createdEvents) {
    const id = e.frame?.data?.run_id ?? e.frame?.data?.runId ?? e.frame?.data?.response_id ?? e.frame?.data?.response?.id;
    if (typeof id === 'string' && id.length > 0 && !runIds.includes(id)) runIds.push(id);
  }
  // Fallback: some servers may omit response.created; derive runs from audio contexts/done frames.
  for (const e of newEvents) {
    const f = redact(e.frame, cfg.apiKey);
    const id = f?.data?.run_id;
    if (typeof id === 'string' && id.length > 0 && !runIds.includes(id) && /^response\.(audio\.context|audio\.done|ended|audio\.started)$/.test(String(f?.action))) runIds.push(id);
  }
  if (runIds.length === 0) {
    out.error = { message: 'no spoken response.run_id observed within the observation window' };
    log('NO RESPONSE observed');
  }

  // Pair each binary chunk with its pending response.audio.context (arrival order).
  // autoAckPlayback keeps exactly that ledger (playback.audio[].ctx); it was installed
  // before the trigger, so every binary of this reply is represented there.
  const contextFrames = newEvents.filter((e) => e.frame?.action === 'response.audio.context');
  const binaryRecords = (playback?.audio ?? [])
    .filter((entry) => entry.ms >= triggerMs)
    .map((entry) => ({
      ms: entry.ms,
      t: entry.t,
      size: entry.size,
      runId: entry.ctx?.run_id ?? null,
      chunkId: entry.ctx?.chunk_id ?? null,
      turnId: entry.ctx?.turn_id ?? null,
    }));

  const runs = [];
  for (const runId of runIds) {
    const evs = newEvents.filter((e) => {
      const d = e.frame?.data ?? {};
      const rid = d.run_id ?? d.runId ?? d.response_id ?? d.responseId ?? d.response?.id ?? (e.frame?.action === 'response.created' ? d.run_id : undefined);
      return rid === runId;
    });
    const contexts = evs.filter((e) => e.frame?.action === 'response.audio.context');
    // Contexts for this run: pending pairing above covers binary; for per-run counts use all context frames with this run id.
    const chunks = binaryRecords.filter((b) => b.runId === runId);
    const byAction = (action) => evs.filter((e) => e.frame?.action === action);
    const created = byAction('response.created');
    const started = byAction('response.audio.started');
    const doneAudio = byAction('response.audio.done');
    const ended = byAction('response.ended');
    const responseDone = byAction('response.done');
    const interrupted = byAction('response.interrupted');
    const audioStopped = byAction('response.audio.stop');
    const fnArgs = byAction('response.function_call_arguments.done');
    const transcriptDone = byAction('output.transcript.done');
    const transcriptText = transcriptDone.map((e) => e.frame?.data?.text).filter((t) => typeof t === 'string').join(' ');
    const pcmBytes = chunks.reduce((sum, b) => sum + b.size, 0);
    const audioDoneFirstMs = doneAudio[0]?.ms ?? null;
    const afterFirstDone = audioDoneFirstMs === null
      ? { contexts: [], chunks: [], started: [], created: [] }
      : {
        contexts: contexts.filter((e) => e.ms > audioDoneFirstMs).map((e) => e.ms),
        chunks: chunks.filter((b) => b.ms > audioDoneFirstMs).map((b) => b.ms),
        started: started.filter((e) => e.ms > audioDoneFirstMs).map((e) => e.ms),
        created: created.filter((e) => e.ms > audioDoneFirstMs).map((e) => e.ms),
      };
    const lastChunkMs = chunks.length > 0 ? chunks[chunks.length - 1].ms : null;
    const audioDoneMs = doneAudio.map((e) => e.ms);
    // For each audio.done: count audio chunks that arrived AFTER it and BEFORE the next terminal.
    const endedMs = ended[0]?.ms ?? null;
    const segments = audioDoneMs.map((ms, index) => {
      const nextMs = index + 1 < audioDoneMs.length ? audioDoneMs[index + 1] : (endedMs ?? Number.POSITIVE_INFINITY);
      return {
        audioDoneMs: ms,
        chunksAfterBeforeNextDoneOrEnded: chunks.filter((b) => b.ms > ms && b.ms < nextMs).length,
        contextsAfterBeforeNextDoneOrEnded: contexts.filter((e) => e.ms > ms && e.ms < nextMs).length,
      };
    });
    const run = {
      runId,
      createdCalls: created.length,
      createdMs: created.map((e) => e.ms),
      createdKind: created[0]?.frame?.data?.kind ?? null,
      turnId: created[0]?.frame?.data?.turn_id ?? ended[0]?.frame?.data?.turn_id ?? doneAudio[0]?.frame?.data?.turn_id ?? null,
      audioStarted: started.length,
      audioStartedMs: started.map((e) => e.ms),
      audioContexts: contexts.length,
      audioChunks: chunks.length,
      pcmBytes,
      firstChunkMs: chunks[0]?.ms ?? null,
      lastChunkMs,
      estimatedAudioMsAt24k: Math.round(pcmBytes / 2 / 24000 * 1000),
      audioDoneCount: doneAudio.length,
      audioDoneMs,
      responseEndedCount: ended.length,
      responseEnded: ended.map((e) => ({ ms: e.ms, status: e.frame?.data?.status ?? null })),
      responseDoneCount: responseDone.length,
      responseDone: responseDone.map((e) => ({ ms: e.ms, status: e.frame?.data?.status ?? e.frame?.data?.response?.status ?? null })),
      responseInterrupted: interrupted.length,
      responseAudioStop: audioStopped.length,
      functionCallArgumentsDone: fnArgs.length,
      audioStoppedAfterFirstDone: audioDoneFirstMs !== null && audioStopped.some((e) => e.ms > audioDoneFirstMs),
      afterFirstAudioDone: {
        audioContexts: afterFirstDone.contexts.length,
        audioChunks: afterFirstDone.chunks.length,
        audioStarted: afterFirstDone.started.length,
        responseCreated: afterFirstDone.created.length,
      },
      segments,
      transcriptDone: transcriptDone.map((e) => ({ ms: e.ms, text: previewString(redact(String(e.frame?.data?.text ?? ''), cfg.apiKey), 600) })),
      transcriptChars: Array.from(transcriptText).length,
      audioChunksAfterEachDone: segments.map((s) => s.chunksAfterBeforeNextDoneOrEnded),
    };
    runs.push(run);
  }
  out.runs = runs;

  const mainRun = runs[0] ?? null;
  let conclusion = 'INCONCLUSIVE: no spoken response run was observed; see error/timeline.';
  if (mainRun !== null) {
    const multiSegment = mainRun.audioDoneCount > 1 && mainRun.audioChunksAfterEachDone.slice(0, -1).some((n) => n > 0);
    const audioAfterDoneBeforeEnded = mainRun.afterFirstAudioDone.audioChunks > 0 || mainRun.afterFirstAudioDone.audioContexts > 0 || mainRun.afterFirstAudioDone.audioStarted > 0;
    if (multiSegment) {
      conclusion = `MULTI-SEGMENT CONFIRMED: run ${mainRun.runId} emitted ${mainRun.audioDoneCount} response.audio.done frames; audio kept arriving after an audio.done before response.ended. Host must treat audio.done as a segment end only (no audioEnd).`;
    } else if (mainRun.audioDoneCount > 1) {
      conclusion = `MULTIPLE audio.done (${mainRun.audioDoneCount}) observed for one run (no audio chunk observed between them); response.ended at ${mainRun.responseEnded[0]?.ms ?? 'n/a'}ms. audio.done is not a safe run terminal.`;
    } else if (mainRun.audioDoneCount === 1 && audioAfterDoneBeforeEnded) {
      conclusion = `ONE audio.done observed so far but audio/context/started still arrived after it before response.ended; audio.done is not the run terminal.`;
    } else if (mainRun.audioDoneCount === 1) {
      conclusion = `SINGLE response.audio.done observed for this long reply (${mainRun.audioChunks} chunks, ~${mainRun.estimatedAudioMsAt24k}ms audio at 24k, transcript ${mainRun.transcriptChars} chars), followed by response.ended. The service did not split this reply into multiple audio.done segments; keep the defensive fix (audio.done must not be treated as terminal) and re-run with an even longer reply/other voices if needed.`;
    } else if (mainRun.audioDoneCount === 0 && mainRun.responseEndedCount > 0) {
      conclusion = `NO response.audio.done observed before response.ended (unexpected); audio.done cannot be relied on as the only terminal.`;
    } else {
      conclusion = `INCOMPLETE: run ${mainRun.runId} produced ${mainRun.audioChunks} chunks, audioDone=${mainRun.audioDoneCount}, ended=${mainRun.responseEndedCount} within the ${MAX_WAIT_MS}ms window.`;
    }
  }
  out.summary = {
    runCount: runs.length,
    mainRunId: mainRun?.runId ?? null,
    audioDoneCount: mainRun?.audioDoneCount ?? null,
    audioDoneMs: mainRun?.audioDoneMs ?? null,
    responseEnded: mainRun?.responseEnded ?? null,
    audioChunks: mainRun?.audioChunks ?? null,
    estimatedAudioMsAt24k: mainRun?.estimatedAudioMsAt24k ?? null,
    transcriptChars: mainRun?.transcriptChars ?? null,
    audioAfterFirstDone: mainRun?.afterFirstAudioDone ?? null,
    multiSegmentConfirmed: mainRun !== null && mainRun.audioDoneCount > 1 && mainRun.audioChunksAfterEachDone.slice(0, -1).some((n) => n > 0),
    conclusion,
  };

  // Non-audio frames (redacted, bounded text) for quick inspection in the artifact.
  out.frames = newEvents
    .filter((e) => !['response.audio.context'].includes(String(e.frame?.action)))
    .map((e) => ({
      ms: e.ms,
      t: e.t,
      action: e.frame?.action ?? null,
      run_id: e.frame?.data?.run_id ?? null,
      turn_id: e.frame?.data?.turn_id ?? null,
      status: e.frame?.data?.status ?? e.frame?.data?.response?.status ?? null,
      kind: e.frame?.data?.kind ?? null,
      text: textOf(e.frame),
    }));
  out.playbackAcks = { contexts: playback.contexts.length, audio: playback.audio.length, sent: playback.sent.length };
  out.sentFrames = playback.sent.map((f) => summarizeOutbound(f)).slice(0, 12);
  out.closeAck = redact(await closeSession(c, { timeoutMs: 5000 }), cfg.apiKey);
  out.closeInfo = c.closeInfo;
} catch (e) {
  out.error = { message: String(e?.message ?? e), httpStatus: e?.httpStatus ?? null, stack: String(e?.stack ?? '').split('\n').slice(0, 4) };
  log('ERROR', e?.message ?? e);
  try { out.closeAck = redact(await closeSession(c, { timeoutMs: 4000 }), cfg.apiKey); } catch { /* ignore */ }
  c.terminate();
} finally {
  try { playback?.stop?.(); } catch { /* ignore */ }
  // Keep the artifact bounded: raw timeline for non-context frames only (contexts dominate long replies).
  try {
    out.timeline = c.timeline
      .filter((entry) => {
        if (entry.kind === 'binary') return false;
        if (entry.dir === 'in' && entry.frame?.action === 'response.audio.context') return false;
        return true;
      })
      .map((entry) => redact(entry, cfg.apiKey));
  } catch { /* ignore */ }
  out.endedAt = nowIso();
  try {
    out.artifact = saveArtifact('p14-long-reply', out);
    log('saved', out.artifact);
  } catch (e) {
    log('failed to save artifact', e?.message ?? e);
  }
  log('P14_SUMMARY ' + JSON.stringify(out.summary));
  process.exit(out.error ? 1 : 0);
}
