// Pre-voice dedup/summarize filter tests (src/moss/prevoice.ts) plus the
// delegation-layer integration (DelegationStateManager preVoiceFilter port).
// Fake model clients only; no network, no real key, no build/dist.
//
//   node --test --test-concurrency=4 test/prevoice-filter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/mock-dsh.mjs';

const {
  createPreVoiceFilter,
  preVoiceContentHash,
  preVoiceSimilarity,
  DEFAULT_PREVOICE_BUDGET_CHARS,
  DEFAULT_PREVOICE_SUMMARIZE_THRESHOLD,
  DEFAULT_PREVOICE_MAX_CALLS_PER_CALL,
  DEFAULT_PREVOICE_TIMEOUT_MS,
  PREVOICE_CONSECUTIVE_FAILURE_LIMIT,
  DEFAULT_PREVOICE_MAX_INPUT_CHARS,
  DEFAULT_PREVOICE_MAX_NEW_TEXT_CHARS,
  stripPreVoiceSourcePrefix,
} = await import('../src/moss/prevoice.ts');
const {
  DelegationStateManager,
  buildSummaryPointerHint,
  PREVOICE_DECIDE_TIMEOUT_MS,
} = await import('../src/delegation/manager.ts');

// ---------------------------------------------------------------------------
// Filter-level helpers
// ---------------------------------------------------------------------------

const TITLE = '周报汇总';
const LONG_TEXT = `《周报汇总》已完成：共读取 6 个文件，发现 2 处问题，涉及 2026 年 12 月 28 日。${'详细过程描述。'.repeat(400)}正文标记XYZ`;
const VALID_SUMMARY = '《周报汇总》已完成：共读取 6 个文件，发现 2 处问题，涉及 2026 年 12 月 28 日。';

function finalFrame(overrides = {}) {
  return {
    kind: 'final',
    status: 'completed',
    delegationId: 'dlg-1',
    content: LONG_TEXT,
    targetTitle: TITLE,
    targetSessionId: 'sess-A',
    ...overrides,
  };
}

function passResult() {
  return { ok: true, content: JSON.stringify({ decision: 'pass', reasonCode: 'ok' }), latencyMs: 1, model: 'nex-n2.6', errorCode: null };
}

function summarizeResult(text = VALID_SUMMARY, reasonCode = 'too_long') {
  return {
    ok: true,
    content: JSON.stringify({ decision: 'summarize', text, reasonCode }),
    latencyMs: 1,
    model: 'nex-n2.6',
    errorCode: null,
  };
}

function dedupResult(reasonCode = 'duplicate') {
  return {
    ok: true,
    content: JSON.stringify({ decision: 'dedup', reasonCode }),
    latencyMs: 1,
    model: 'nex-n2.6',
    errorCode: null,
  };
}

function makeModel(handler) {
  const calls = [];
  const model = {
    kind: 'moss',
    async complete(input) {
      calls.push(input);
      if (handler) return handler(input, calls.length - 1);
      return passResult();
    },
  };
  return { model, calls };
}

function makeFilter(options = {}) {
  const logs = [];
  const logger = {
    debug: (...args) => logs.push({ level: 'debug', args }),
    info: (...args) => logs.push({ level: 'info', args }),
    warn: (...args) => logs.push({ level: 'warn', args }),
  };
  let clock = 1_700_000_000_000;
  const { model, calls, ...rest } = options;
  const filter = createPreVoiceFilter({
    getMode: 'getMode' in rest ? rest.getMode : () => options.mode ?? 'on',
    getReviewModel: 'getReviewModel' in rest ? rest.getReviewModel : () => model,
    getRecentSpoken: 'getRecentSpoken' in rest ? rest.getRecentSpoken : () => options.recentSpoken ?? [],
    now: 'now' in rest ? rest.now : () => (clock += 7),
    logger,
    ...(rest.budgetChars !== undefined ? { budgetChars: rest.budgetChars } : {}),
    ...(rest.summarizeThreshold !== undefined ? { summarizeThreshold: rest.summarizeThreshold } : {}),
    ...(rest.timeoutMs !== undefined ? { timeoutMs: rest.timeoutMs } : {}),
    ...(rest.maxCallsPerCall !== undefined ? { maxCallsPerCall: rest.maxCallsPerCall } : {}),
            ...(rest.similarity !== undefined ? { similarity: rest.similarity } : {}),
            ...(rest.getCallId !== undefined ? { getCallId: rest.getCallId } : {}),
            ...(rest.maxInputChars !== undefined ? { maxInputChars: rest.maxInputChars } : {}),
            ...(rest.maxNewTextChars !== undefined ? { maxNewTextChars: rest.maxNewTextChars } : {}),
  });
  return { filter, model, calls, logs };
}

function logText(logs) {
  return JSON.stringify(logs);
}

// ---------------------------------------------------------------------------
// 1. Prescreen / mode
// ---------------------------------------------------------------------------

test('prevoice prescreen: short text with no similar history passes without calling the model', async () => {
  const { model, calls } = makeModel(() => summarizeResult());
  const { filter, logs } = makeFilter({ model });
  const decision = await filter.decide({ kind: 'progress', status: 'running', delegationId: 'd1', content: '正在读取文件。' });
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 0, 'the model must not be called for a short, non-similar frame');
  assert.equal(logs.length, 0);
});

test('prevoice prescreen: short text similar to earlier same-kind history DOES call the model', async () => {
  const { model, calls } = makeModel(() => passResult());
  const { filter } = makeFilter({ model });
  filter.record(
    { kind: 'progress', status: 'running', delegationId: 'd1', content: '《周报汇总》任务仍在运行，完成后会播报完整结果。' },
    '《周报汇总》任务仍在运行，完成后会播报完整结果。',
  );
  const decision = await filter.decide({
    kind: 'progress',
    status: 'running',
    delegationId: 'd1',
    content: '《周报汇总》任务仍在运行，完成后将播报完整结果。',
  });
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 1, 'similar same-kind history is a dedup candidate');
});

test('prevoice mode off: never calls the model even for >2000 content', async () => {
  const { model, calls } = makeModel(() => summarizeResult());
  const { filter } = makeFilter({ model, mode: 'off' });
  const decision = await filter.decide(finalFrame());
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 0);
});

test('prevoice constants: default budget 1800, threshold 2000, 12 calls, timeout 6000/8000, input caps, 3 failures', () => {
  assert.equal(DEFAULT_PREVOICE_BUDGET_CHARS, 1800);
  assert.equal(DEFAULT_PREVOICE_SUMMARIZE_THRESHOLD, 2000);
  assert.equal(DEFAULT_PREVOICE_MAX_CALLS_PER_CALL, 12);
  assert.equal(DEFAULT_PREVOICE_TIMEOUT_MS, 6000);
  assert.equal(PREVOICE_DECIDE_TIMEOUT_MS, 8000);
  assert.equal(DEFAULT_PREVOICE_MAX_INPUT_CHARS, 12000);
  assert.equal(DEFAULT_PREVOICE_MAX_NEW_TEXT_CHARS, 8000);
  assert.equal(PREVOICE_CONSECUTIVE_FAILURE_LIMIT, 3);
  assert.equal(Array.from(LONG_TEXT).length > 2000, true);
  assert.equal(Array.from(VALID_SUMMARY).length <= 1800, true);
  assert.ok(preVoiceSimilarity('《周报汇总》任务仍在运行，完成后会播报完整结果。', '《周报汇总》任务仍在运行，完成后会播报完整结果。') === 1);
});

// ---------------------------------------------------------------------------
// 2. Summarize path (valid + every hard-check fallback)
// ---------------------------------------------------------------------------

test('prevoice summarize: >2000 frame + grounded summary -> rewrite <=1800 with metadata-only logs', async () => {
  const recentSpoken = Array.from({ length: 9 }, (_, i) => ({ at: 1_700_000_000_000 + i, text: `最近一句 ${i}` }));
  const { model, calls } = makeModel(() => summarizeResult());
  const { filter, logs } = makeFilter({ model, recentSpoken });
  const frame = finalFrame();
  const decision = await filter.decide(frame);
  assert.deepEqual(decision, { action: 'rewrite', content: VALID_SUMMARY, summarized: true });
  assert.ok(Array.from(decision.content).length <= 1800);
  assert.equal(calls.length, 1);

  const call = calls[0];
  assert.equal(call.maxTokens, 1024);
  assert.equal(call.timeoutMs, 6000);
  assert.match(call.system, /你是语音播报的编辑/);
  const user = JSON.parse(call.user);
  assert.equal(user.schema, 'concertante.prevoice.v1');
  assert.equal(user.budgetChars, 1800);
  assert.deepEqual(user.newText, {
    kind: 'final',
    status: 'completed',
    text: LONG_TEXT,
    targetTitle: TITLE,
    delegationId: 'dlg-1',
  });
  assert.deepEqual(user.taskHistory, []);
  assert.equal(user.recentSpoken.length, 6, 'recentSpoken is capped at the last 6 entries');
  assert.equal(user.recentSpoken[5].text, '最近一句 8');

  // Metadata-only logging: decision / reason / latency / counts / hash prefix /
  // fallback, and NEVER the body text or the summary text.
  const serialized = logText(logs);
  const meta = filter.getLastDecisionMetadata();
  assert.equal(meta.action, 'rewrite');
  assert.equal(meta.reasonCode, 'too_long');
  assert.equal(meta.inputChars, Array.from(LONG_TEXT).length);
  assert.equal(meta.outputChars, Array.from(VALID_SUMMARY).length);
  assert.equal(meta.hash, preVoiceContentHash(LONG_TEXT));
  assert.match(String(meta.hash), /^[0-9a-f]{8}$/);
  assert.equal(meta.fallback, false);
  assert.equal(typeof meta.latencyMs, 'number');
  assert.equal(serialized.includes('正文标记XYZ'), false, 'frame body must never be logged');
  assert.equal(serialized.includes('共读取 6 个文件'), false, 'summary text must never be logged');
});

test('prevoice summarize: an invented number is rejected -> pass', async () => {
  const { model, calls } = makeModel(() => summarizeResult('汇总：共读取 6 个文件，发现 99 处问题。'));
  const { filter } = makeFilter({ model });
  const decision = await filter.decide(finalFrame());
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 1);
  assert.equal(filter.getLastDecisionMetadata().fallback, true);
  assert.equal(filter.getLastDecisionMetadata().reasonCode, 'summary-new-number');
});

test('prevoice summarize: over budget / empty / ungrounded chars / wrong title are rejected -> pass', async () => {
  const cases = [
    { name: 'over budget', text: '甲'.repeat(1801), source: '甲'.repeat(2100), reason: 'summary-over-budget' },
    { name: 'empty', text: '   ', source: '甲'.repeat(2100), reason: 'summary-empty' },
    {
      name: 'ungrounded chars',
      text: `${'甲'.repeat(100)}${'乙'.repeat(20)}`,
      source: '甲'.repeat(2100),
      reason: 'summary-new-chars',
    },
    {
      name: 'wrong title',
      text: '《别的标题》已完成。',
      source: '《别的标题》已完成。' + '甲'.repeat(2100),
      reason: 'summary-title-mismatch',
    },
    {
      name: 'unpaired open bracket',
      text: '《周报汇总》已完成，另有《未闭合。',
      source: '《周报汇总》已完成，另有《未闭合。' + '甲'.repeat(2100),
      reason: 'summary-title-mismatch',
    },
    {
      name: 'unpaired close bracket',
      text: '《周报汇总》已完成》。',
      source: '《周报汇总》已完成》。' + '甲'.repeat(2100),
      reason: 'summary-title-mismatch',
    },
  ];
  for (const entry of cases) {
    const { model } = makeModel(() => summarizeResult(entry.text));
    const { filter } = makeFilter({ model });
    const decision = await filter.decide(finalFrame({ content: entry.source, targetTitle: TITLE }));
    assert.deepEqual(decision, { action: 'pass' }, entry.name);
    assert.equal(filter.getLastDecisionMetadata().reasonCode, entry.reason, entry.name);
    assert.equal(filter.getLastDecisionMetadata().fallback, true, entry.name);
  }
});

test('prevoice summarize: a summary for input <=2000 is rejected -> pass', async () => {
  const { model, calls } = makeModel(() => summarizeResult('简短摘要。'));
  const { filter } = makeFilter({ model });
  // Make it a candidate via similar history so the model is actually asked.
  filter.record(
    { kind: 'progress', status: 'running', delegationId: 'd1', content: '《周报汇总》任务仍在运行，完成后会播报完整结果。' },
    '《周报汇总》任务仍在运行，完成后会播报完整结果。',
  );
  const decision = await filter.decide({
    kind: 'progress',
    status: 'running',
    delegationId: 'd1',
    content: '《周报汇总》任务仍在运行，完成后将播报完整结果。',
  });
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 1);
  assert.equal(filter.getLastDecisionMetadata().reasonCode, 'summarize-not-needed');
});

// ---------------------------------------------------------------------------
// 3. Dedup path (code-confirmed only)
// ---------------------------------------------------------------------------

test('prevoice final dedup: only an identical final already spoken for this task may drop', async () => {
  const frame = { kind: 'final', status: 'completed', delegationId: 'df', content: '任务已完成，结果是 A。' };

  // Similar final but not identical -> pass.
  {
    const { model, calls } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record(frame, '任务已完成，结果是 A！');
    const decision = await filter.decide(frame);
    assert.deepEqual(decision, { action: 'pass' }, 'similar-but-different final must not drop');
    assert.equal(calls.length, 1);
  }
  // Identical text only in progress history -> pass (final needs a final entry).
  {
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record({ ...frame, kind: 'progress', status: 'running' }, frame.content);
    const decision = await filter.decide(frame);
    assert.deepEqual(decision, { action: 'pass' });
  }
  // Identical final already spoken -> drop.
  {
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record(frame, frame.content);
    const decision = await filter.decide(frame);
    assert.deepEqual(decision, { action: 'drop', reasonCode: 'duplicate' });
  }
});

test('prevoice progress/waiting dedup: similar + no_new_info (or exact) drops; otherwise pass', async () => {
  const historyFrame = {
    kind: 'progress',
    status: 'running',
    delegationId: 'dp',
    content: '《周报汇总》任务仍在运行，完成后会播报完整结果。',
  };
  const nearFrame = { ...historyFrame, content: '《周报汇总》任务仍在运行，完成后将播报完整结果。' };

  // Similar + no_new_info -> drop.
  {
    const { model } = makeModel(() => dedupResult('no_new_info'));
    const { filter } = makeFilter({ model });
    filter.record(historyFrame, historyFrame.content);
    assert.deepEqual(await filter.decide(nearFrame), { action: 'drop', reasonCode: 'no_new_info' });
  }
  // Similar but reasonCode=duplicate (not exact) -> pass.
  {
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record(historyFrame, historyFrame.content);
    assert.deepEqual(await filter.decide(nearFrame), { action: 'pass' });
  }
  // Exact same text with duplicate -> drop.
  {
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record(historyFrame, historyFrame.content);
    assert.deepEqual(await filter.decide({ ...historyFrame }), { action: 'drop', reasonCode: 'duplicate' });
  }
  // Same text but different kind (waiting vs progress) -> pass unless exact same kind.
  {
    const { model } = makeModel(() => dedupResult('no_new_info'));
    const { filter } = makeFilter({ model });
    filter.record(historyFrame, historyFrame.content);
    assert.deepEqual(await filter.decide({ ...nearFrame, kind: 'waiting', status: 'waiting_user' }), { action: 'pass' });
  }
  // waiting exact match with waiting history -> drop.
  {
    const waitingFrame = { kind: 'waiting', status: 'waiting_user', delegationId: 'dp', content: '需要你处理（权限审批）。' };
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model });
    filter.record(waitingFrame, waitingFrame.content);
    assert.deepEqual(await filter.decide(waitingFrame), { action: 'drop', reasonCode: 'duplicate' });
  }
});

test('prevoice dedup: model says dedup but code cannot confirm -> pass', async () => {
  const { model, calls } = makeModel(() => dedupResult('no_new_info'));
  const { filter } = makeFilter({ model });
  // No history at all, but a >2000 frame makes the model get called.
  const decision = await filter.decide(finalFrame());
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 1);
  assert.equal(filter.getLastDecisionMetadata().reasonCode, 'dedup-unverified');
});

// ---------------------------------------------------------------------------
// 4. Shadow mode
// ---------------------------------------------------------------------------

test('prevoice shadow: full validation runs, returns shadow(would, reasonCode), never drops/rewrites', async () => {
  // Long frame -> would rewrite.
  {
    const { model, calls } = makeModel(() => summarizeResult());
    const { filter } = makeFilter({ model, mode: 'shadow' });
    const decision = await filter.decide(finalFrame());
    assert.deepEqual(decision, { action: 'shadow', would: 'rewrite', reasonCode: 'too_long' });
    assert.equal(calls.length, 1);
  }
  // Duplicate final -> would drop.
  {
    const frame = { kind: 'final', status: 'completed', delegationId: 'ds', content: '结果：A。' };
    const { model } = makeModel(() => dedupResult('duplicate'));
    const { filter } = makeFilter({ model, mode: 'shadow' });
    filter.record(frame, frame.content);
    const decision = await filter.decide(frame);
    assert.deepEqual(decision, { action: 'shadow', would: 'drop', reasonCode: 'duplicate' });
  }
  // Shadow with a failed validation falls back to pass.
  {
    const { model } = makeModel(() => summarizeResult('新数字 999。'));
    const { filter } = makeFilter({ model, mode: 'shadow' });
    assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
  }
});

// ---------------------------------------------------------------------------
// 5. Cost budget, circuit breaker, cache, timeout
// ---------------------------------------------------------------------------

test('prevoice call budget: at most 12 model calls per call; cache and models unavailable do not block others', async () => {
  const { model, calls } = makeModel(() => summarizeResult('甲'.repeat(10)));
  const { filter } = makeFilter({ model });
  for (let i = 0; i < 12; i += 1) {
    const content = '甲'.repeat(2001 + i);
    const decision = await filter.decide(finalFrame({ content }));
    assert.equal(decision.action, 'rewrite', `call ${i + 1}`);
  }
  assert.equal(calls.length, 12);
  const thirteenth = await filter.decide(finalFrame({ content: '甲'.repeat(2013) }));
  assert.deepEqual(thirteenth, { action: 'pass' });
  assert.equal(calls.length, 12, '13th distinct frame must not call the model');
  assert.equal(filter.getLastDecisionMetadata().reasonCode, 'call-budget-exhausted');

  // resetCall() opens a fresh budget.
  filter.resetCall();
  const afterReset = await filter.decide(finalFrame({ content: '甲'.repeat(2014) }));
  assert.equal(afterReset.action, 'rewrite');
  assert.equal(calls.length, 13);
});

test('prevoice call budget: getCallId change resets per-call state automatically', async () => {
  let callId = 'call-1';
  const { model, calls } = makeModel(() => summarizeResult('甲'.repeat(10)));
  const { filter } = makeFilter({ model, getCallId: () => callId, maxCallsPerCall: 2 });
  await filter.decide(finalFrame({ content: '甲'.repeat(2001) }));
  await filter.decide(finalFrame({ content: '甲'.repeat(2002) }));
  assert.deepEqual(await filter.decide(finalFrame({ content: '甲'.repeat(2003) })), { action: 'pass' });
  assert.equal(calls.length, 2);
  callId = 'call-2';
  const next = await filter.decide(finalFrame({ content: '甲'.repeat(2004) }));
  assert.equal(next.action, 'rewrite');
  assert.equal(calls.length, 3);
});

test('prevoice cache: same delegationId + same content hash is answered from cache within one call', async () => {
  const { model, calls } = makeModel(() => summarizeResult('甲'.repeat(10)));
  const { filter } = makeFilter({ model });
  const content = '甲'.repeat(2100);
  const first = await filter.decide(finalFrame({ delegationId: 'dc', content }));
  const second = await filter.decide(finalFrame({ delegationId: 'dc', content }));
  assert.deepEqual(first, second);
  assert.equal(first.action, 'rewrite');
  assert.equal(calls.length, 1, 'same delegation + content must reuse the cached decision');
  // Different delegationId is a different cache key.
  const other = await filter.decide(finalFrame({ delegationId: 'dc-2', content }));
  assert.equal(other.action, 'rewrite');
  assert.equal(calls.length, 2);
});

test('prevoice circuit breaker: 3 consecutive failures (parse / validation / model) stop further calls', async () => {
  const responses = [
    { ok: true, content: 'not json at all', latencyMs: 1, model: 'nex-n2.6', errorCode: null }, // parse failure
    summarizeResult('新数字 999。'), // validation failure
    { ok: false, content: '', latencyMs: 1, model: 'nex-n2.6', errorCode: 'network' }, // model failure
  ];
  const { model, calls } = makeModel((_input, index) => responses[Math.min(index, responses.length - 1)]);
  const { filter } = makeFilter({ model });
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await filter.decide(finalFrame({ content: '甲'.repeat(2001 + i) })), { action: 'pass' });
  }
  assert.equal(calls.length, 3);
  assert.equal(filter.getLastDecisionMetadata().failures, 3);
  // Circuit now open: no model call.
  assert.deepEqual(await filter.decide(finalFrame({ content: '甲'.repeat(2010) })), { action: 'pass' });
  assert.equal(calls.length, 3);
  assert.equal(filter.getLastDecisionMetadata().reasonCode, 'circuit-open');

  // resetCall closes it again.
  filter.resetCall();
  const next = await filter.decide(finalFrame({ content: '甲'.repeat(2011) }));
  assert.equal(next.action, 'pass'); // response[2] still ok:false
  assert.equal(calls.length, 4);
});

test('prevoice circuit breaker: a successful pass resets the consecutive failure streak', async () => {
  const responses = [
    { ok: false, content: '', latencyMs: 1, model: 'nex-n2.6', errorCode: 'network' },
    { ok: false, content: '', latencyMs: 1, model: 'nex-n2.6', errorCode: 'network' },
    passResult(),
    { ok: false, content: '', latencyMs: 1, model: 'nex-n2.6', errorCode: 'network' },
    { ok: false, content: '', latencyMs: 1, model: 'nex-n2.6', errorCode: 'network' },
  ];
  const { model, calls } = makeModel((_input, index) => responses[index] ?? passResult());
  const { filter } = makeFilter({ model });
  for (let i = 0; i < 6; i += 1) {
    await filter.decide(finalFrame({ content: '甲'.repeat(2001 + i) }));
  }
  // Calls: 1,2 fail; 3 passes (streak reset); 4,5 fail; 6 would need the model
  // but the streak (3: 4,5,6) is only 2 before call 6 -> call 6 happens (response fallback pass).
  assert.equal(calls.length, 6);
});

test('prevoice: missing model client / throwing client / timeout all resolve to pass without throwing', async () => {
  // getReviewModel() -> undefined.
  {
    const logs = [];
    const filter = createPreVoiceFilter({
      getMode: () => 'on',
      getReviewModel: () => undefined,
      getRecentSpoken: () => [],
      logger: { debug: (...a) => logs.push(a) },
    });
    assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
    assert.equal(filter.getLastDecisionMetadata().reasonCode, 'model-unavailable');
  }
  // complete() throws.
  {
    const model = {
      kind: 'moss',
      async complete() {
        throw new Error('boom SECRET_KEY_MARKER');
      },
    };
    const { filter, logs } = makeFilter({ model });
    assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
    assert.equal(logText(logs).includes('SECRET_KEY_MARKER'), false);
  }
  // complete() hangs -> filter-side timeout -> pass.
  {
    const model = {
      kind: 'moss',
      complete() {
        return new Promise(() => {});
      },
    };
    const { filter } = makeFilter({ model, timeoutMs: 20 });
    const started = Date.now();
    assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
    assert.ok(Date.now() - started < 1000, 'a hanging model must not hang decide()');
    assert.equal(filter.getLastDecisionMetadata().reasonCode, 'timeout');
  }
});

// ---------------------------------------------------------------------------
// 6. record() history
// ---------------------------------------------------------------------------

test('prevoice record: writes per-delegation history, truncates to 2000 code points, keeps at most 20 entries', () => {
  const { model } = makeModel();
  const { filter } = makeFilter({ model });
  const frame = { kind: 'progress', status: 'running', delegationId: 'dh', content: 'x' };
  filter.record(frame, '甲'.repeat(2500));
  let history = filter.getHistory('dh');
  assert.equal(history.length, 1);
  assert.equal(Array.from(history[0].text).length, 2000);
  assert.equal(history[0].kind, 'progress');
  assert.equal(history[0].status, 'running');
  assert.equal(typeof history[0].at, 'number');

  for (let i = 0; i < 24; i += 1) filter.record({ ...frame, content: `已播 ${i}` }, `已播 ${i}`);
  history = filter.getHistory('dh');
  assert.equal(history.length, 20);
  assert.equal(history[history.length - 1].text, '已播 23');
  assert.equal(history[0].text, '已播 4');
  // Other delegations stay isolated.
  assert.equal(filter.getHistory('other').length, 0);
  // Empty / invalid input is ignored, never throws.
  filter.record(frame, '');
  filter.record({ kind: 'bogus', status: 'x', delegationId: 'dh', content: 'x' }, 'text');
  assert.equal(filter.getHistory('dh').length, 20);
});

test('prevoice dispose: clears history and makes later decisions/records no-ops', async () => {
  const { model, calls } = makeModel(() => summarizeResult());
  const { filter } = makeFilter({ model });
  filter.record({ kind: 'progress', status: 'running', delegationId: 'dd', content: 'x' }, 'x');
  assert.equal(filter.getHistory('dd').length, 1);
  filter.dispose();
  assert.equal(filter.getHistory('dd').length, 0);
  assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
  assert.equal(calls.length, 0);
  filter.record({ kind: 'progress', status: 'running', delegationId: 'dd', content: 'x' }, 'x');
  assert.equal(filter.getHistory('dd').length, 0);
});

// ---------------------------------------------------------------------------
// 7. Delegation layer integration
// ---------------------------------------------------------------------------

class FakeOutbox {
  constructor() {
    this.frames = new Map();
    this.failAppend = false;
  }
  async append(frame) {
    if (this.failAppend) throw new Error('disk full');
    this.frames.set(frame.id, { ...frame });
    return { ...frame };
  }
  async ackByEventId(eventId) {
    for (const [id, frame] of [...this.frames]) {
      if (frame.eventId === eventId) this.frames.delete(id);
    }
  }
  async pendingAll() {
    return [...this.frames.values()].map((frame) => ({ ...frame }));
  }
  async pendingForDelegation(delegationId) {
    return [...this.frames.values()].filter((frame) => frame.delegationId === delegationId).map((frame) => ({ ...frame }));
  }
  async removeFrame(id) {
    return this.frames.delete(id);
  }
  all() {
    return [...this.frames.values()].map((frame) => ({ ...frame }));
  }
}

class FakeTasks {
  constructor() {
    this.map = new Map();
  }
  async upsert(task) {
    this.map.set(task.taskId, structuredClone(task));
    return structuredClone(task);
  }
  async get(taskId) {
    const found = this.map.get(taskId);
    return found ? structuredClone(found) : undefined;
  }
  async list() {
    return [...this.map.values()].map((task) => structuredClone(task));
  }
  all() {
    return [...this.map.values()].map((task) => structuredClone(task));
  }
}

class FakeConnection {
  constructor() {
    this.handlers = new Map();
    this.sent = [];
  }
  on(event, handler) {
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler);
    this.handlers.set(event, set);
  }
  off(event, handler) {
    const set = this.handlers.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(event);
  }
  async sendAppend(request) {
    this.sent.push({ ...request });
  }
  async sendDelegationCancel() {
    return true;
  }
  emit(event, payload) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) handler(payload);
  }
}

function createExecutor() {
  const calls = [];
  return {
    calls,
    run(task, context) {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      calls.push({ task, context, reportProgress: context.reportProgress, resolve, reject });
      return promise;
    },
  };
}

function setupDelegation(options = {}) {
  const outbox = options.outbox ?? new FakeOutbox();
  const tasks = new FakeTasks();
  const connection = new FakeConnection();
  const executor = options.executor ?? createExecutor();
  const target = options.target ?? { sessionId: 'sess-A', title: '会话A标题' };
  const manager = new DelegationStateManager({
    outbox,
    tasks,
    connection,
    executor,
    currentTargetProvider: () => target,
    preVoiceFilter: options.preVoiceFilter,
    taskCreatedReceipt: options.taskCreatedReceipt === true,
    spokenProgressHoldMs: options.spokenProgressHoldMs === undefined ? 0 : options.spokenProgressHoldMs,
    finalAppendMaxAttempts: options.finalAppendMaxAttempts ?? 1,
    minSpokenIntervalMs: 0,
    now: () => Date.now(),
  });
  return { manager, outbox, tasks, connection, executor, target };
}

async function flushManager(manager, rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await manager.flush();
  }
}

function makeRecordingFilter(handler) {
  const decided = [];
  const recorded = [];
  return {
    decided,
    recorded,
    filter: {
      enabled: () => true,
      async decide(frame) {
        decided.push(structuredClone(frame));
        return handler ? handler(frame, decided.length - 1) : { action: 'pass' };
      },
      record(frame, sentText) {
        recorded.push({ frame: structuredClone(frame), sentText });
      },
    },
  };
}

test('delegation: rewrite final lands in the Outbox as summary + pointer sentence; record gets the real sent text', async () => {
  const { filter, decided, recorded } = makeRecordingFilter(() => ({
    action: 'rewrite',
    content: '摘要：完成了 3 项。',
    summarized: true,
  }));
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-rw', objective: '写周报' });
  await flushManager(h.manager);
  assert.equal(h.executor.calls.length, 1);
  h.executor.calls[0].resolve({ status: 'completed', result: '很长的原始结果正文' });
  await flushManager(h.manager);

  assert.equal(decided.length, 1);
  assert.deepEqual(decided[0], {
    kind: 'final',
    status: 'completed',
    delegationId: 'dlg-rw',
    content: '很长的原始结果正文',
    targetTitle: '会话A标题',
    targetSessionId: 'sess-A',
  });
  const frames = h.outbox.all();
  assert.equal(frames.length, 1);
  const expectedHint = buildSummaryPointerHint('会话A标题', 'sess-A');
  assert.equal(expectedHint, '（完整结果在目标会话《会话A标题》里）');
  const expectedContent = `摘要：完成了 3 项。${expectedHint}`;
  assert.equal(frames[0].content, expectedContent);
  assert.equal(frames[0].kind, 'commentary');
  assert.equal(frames[0].status, 'completed');
  assert.equal(h.connection.sent.length, 1);
  assert.equal(h.connection.sent[0].content, expectedContent);

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].frame.kind, 'final');
  assert.equal(recorded[0].frame.content, '很长的原始结果正文');
  assert.equal(recorded[0].sentText, expectedContent, 'record must receive the text actually put in the Outbox');
});

test('delegation: a drop decision for a final is ignored; the original final is still persisted, sent and recorded', async () => {
  const { filter, decided, recorded } = makeRecordingFilter(() => ({ action: 'drop', reasonCode: 'duplicate' }));
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-drop', objective: 'x' });
  await flushManager(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: '重复的最终结果' });
  await flushManager(h.manager);

  assert.equal(decided.length, 1, 'the final was still offered to the filter');
  assert.equal(h.outbox.all().length, 1, 'the delegation layer never drops a final frame');
  assert.equal(h.outbox.all()[0].content, '重复的最终结果', 'a drop decision falls back to the original text');
  assert.equal(h.connection.sent.length, 1, 'the final is sent as usual');
  assert.equal(h.connection.sent[0].content, '重复的最终结果');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].frame.kind, 'final');
  assert.equal(recorded[0].sentText, '重复的最终结果');
  const task = h.tasks.all().find((entry) => entry.delegationId === 'dlg-drop');
  assert.equal(task.status, 'completed');
  assert.equal(task.result, '重复的最终结果');
});

test('delegation: rewrite final still goes through the 2000-code-point protection (tail + pointer hint)', async () => {
  const longSummary = '甲'.repeat(1995);
  const { filter, recorded } = makeRecordingFilter(() => ({ action: 'rewrite', content: longSummary, summarized: true }));
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-long', objective: 'x' });
  await flushManager(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: '原始结果' });
  await flushManager(h.manager);

  const frames = h.outbox.all();
  assert.equal(frames.length, 1);
  const sent = frames[0].content;
  assert.ok(Array.from(sent).length <= 2000, 'final frame must stay within 2000 code points');
  assert.match(sent, /完整结果在目标会话《会话A标题》里/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].sentText, sent, 'record must see the clamped/hinted text');
});

test('delegation: progress rewrite and drop go through decide before clamp/persist', async () => {
  // rewrite
  {
    const { filter, decided, recorded } = makeRecordingFilter((frame) => (
      frame.kind === 'progress' ? { action: 'rewrite', content: '进度摘要。', summarized: true } : { action: 'pass' }
    ));
    const h = setupDelegation({ preVoiceFilter: filter });
    h.connection.emit('delegation-created', { delegationId: 'dlg-prw', objective: 'x' });
    await flushManager(h.manager);
    const report = h.executor.calls[0].reportProgress('进度原文', { spoken: true });
    assert.equal(await report, true);
    await flushManager(h.manager);
    const frames = h.outbox.all();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].content, '进度摘要。');
    assert.equal(decided.length, 1);
    assert.equal(decided[0].kind, 'progress');
    assert.equal(decided[0].content, '进度原文');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].frame.kind, 'progress');
    assert.equal(recorded[0].sentText, '进度摘要。');
    h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
    await flushManager(h.manager);
  }
  // drop
  {
    const { filter, recorded } = makeRecordingFilter((frame) => (
      frame.kind === 'progress' ? { action: 'drop', reasonCode: 'duplicate' } : { action: 'pass' }
    ));
    const h = setupDelegation({ preVoiceFilter: filter });
    h.connection.emit('delegation-created', { delegationId: 'dlg-prd', objective: 'x' });
    await flushManager(h.manager);
    const report = h.executor.calls[0].reportProgress('重复进度', { spoken: true });
    assert.equal(await report, false);
    await flushManager(h.manager);
    assert.equal(h.outbox.all().length, 0);
    assert.equal(recorded.length, 0);
    const task = h.tasks.all().find((entry) => entry.delegationId === 'dlg-prd');
    assert.equal(task.progress.length, 0, 'a dropped progress must not be recorded on the task');
    h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
    await flushManager(h.manager);
  }
});

test('delegation: waiting_user notice is offered with kind=waiting; rewrite accepted', async () => {
  const { filter, decided, recorded } = makeRecordingFilter((frame) => (
    frame.kind === 'waiting' ? { action: 'rewrite', content: '正在等待你审批。', summarized: true } : { action: 'pass' }
  ));
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-wait', objective: 'x' });
  await flushManager(h.manager);
  const report = h.executor.calls[0].reportProgress('需要你处理（权限审批）：目标会话正在等待你的回答或审批。', {
    spoken: true,
    priority: true,
    noticeKind: 'waiting_user',
  });
  assert.equal(await report, true);
  await flushManager(h.manager);
  assert.equal(decided.length, 1);
  assert.equal(decided[0].kind, 'waiting');
  assert.equal(decided[0].status, 'running');
  const frames = h.outbox.all();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].content, '正在等待你审批。');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].frame.kind, 'waiting');
  h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
  await flushManager(h.manager);
});

// ---------------------------------------------------------------------------
// 8. Review fixes: numeric/char grounding, call switch, prefix, input caps,
//    history version cache, off-record, serialization + priority preemption,
//    persistence-before-record, hanging-final decide cancellation.
// ---------------------------------------------------------------------------

test('prevoice summarize numeric grounding: invented % / sign / time tokens are rejected, comma grouping is equivalent', async () => {
  const filler = '甲'.repeat(2100);
  const cases = [
    {
      name: 'invented percent',
      source: `共处理 50 个文件。${filler}`,
      summary: '共处理 50% 个文件。',
      expect: 'pass',
      reason: 'summary-new-number',
    },
    {
      name: 'invented negative sign',
      source: `今天升温 5 度。${filler}`,
      summary: '今天升温 -5 度。',
      expect: 'pass',
      reason: 'summary-new-number',
    },
    {
      name: 'comma grouping equals the ungrouped number',
      source: `共写入 10000 行。${filler}`,
      summary: '共写入 10,000 行。',
      expect: 'rewrite',
    },
    {
      name: 'changed time',
      source: `会议在 12:30 开始。${filler}`,
      summary: '会议在 12:31 开始。',
      expect: 'pass',
      reason: 'summary-new-number',
    },
    {
      name: 'grounded percent is accepted',
      source: `占比 50% 的样本通过。${filler}`,
      summary: '占比 50% 的样本通过。',
      expect: 'rewrite',
    },
  ];
  for (const entry of cases) {
    const { model } = makeModel(() => summarizeResult(entry.summary));
    const { filter } = makeFilter({ model });
    const decision = await filter.decide(finalFrame({ content: entry.source, targetTitle: TITLE }));
    if (entry.expect === 'rewrite') {
      assert.deepEqual(decision, { action: 'rewrite', content: entry.summary, summarized: true }, entry.name);
    } else {
      assert.deepEqual(decision, { action: 'pass' }, entry.name);
      assert.equal(filter.getLastDecisionMetadata().reasonCode, entry.reason, entry.name);
    }
  }
});

test('prevoice enabled probe: on/shadow true, off and throwing getMode false', async () => {
  assert.equal(makeFilter({ mode: 'on' }).filter.enabled(), true);
  assert.equal(makeFilter({ mode: 'shadow' }).filter.enabled(), true);
  assert.equal(makeFilter({ mode: 'off' }).filter.enabled(), false);
  const { filter } = makeFilter({
    mode: 'on',
    getMode: () => {
      throw new Error('settings unavailable');
    },
  });
  assert.equal(filter.enabled(), false);
  assert.deepEqual(await filter.decide(finalFrame()), { action: 'pass' });
});

test('prevoice mode off: record keeps no spoken text in history', () => {
  const { filter } = makeFilter({ mode: 'off' });
  filter.record(
    { kind: 'progress', status: 'running', delegationId: 'd-off', content: '正文' },
    '正文',
  );
  assert.equal(filter.getHistory('d-off').length, 0);
  assert.equal(filter.getLastDecisionMetadata(), undefined);
});

test('prevoice call switch during an in-flight decision discards the result (pass, no failure, no cache)', async () => {
  let callId = 'call-1';
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const model = {
    kind: 'moss',
    async complete() {
      calls += 1;
      if (calls === 1) {
        await gate;
        return summarizeResult('甲'.repeat(10));
      }
      return passResult();
    },
  };
  let clock = 1_700_000_000_000;
  const filter = createPreVoiceFilter({
    getMode: () => 'on',
    getReviewModel: () => model,
    getRecentSpoken: () => [],
    getCallId: () => callId,
    now: () => (clock += 7),
  });
  const frame = finalFrame({ delegationId: 'dlg-switch', content: '甲'.repeat(2100) });
  const pending = filter.decide(frame);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  callId = 'call-2';
  release();
  assert.deepEqual(await pending, { action: 'pass' }, 'stale result after a call switch must be discarded');
  const second = await filter.decide(frame);
  assert.deepEqual(second, { action: 'pass' }, 'the follow-up call really asks the model again');
  assert.equal(calls, 2, 'the stale rewrite must not have been cached');
});

test('prevoice prefix: the fixed source prefix is stripped for similarity/prescreen but kept in history', async () => {
  const prefix = `[会话:${'长'.repeat(40)}·s1 · 任务:task-000] `;
  assert.equal(stripPreVoiceSourcePrefix(`${prefix}正文`), '正文');
  assert.equal(preVoiceSimilarity(`${prefix}甲`, `${prefix}乙`), preVoiceSimilarity('甲', '乙'));
  assert.ok(preVoiceSimilarity(`${prefix}甲`, `${prefix}乙`) < 0.8);
  const { model, calls } = makeModel(() => passResult());
  const { filter } = makeFilter({ model });
  const historyFrame = {
    kind: 'progress',
    status: 'running',
    delegationId: 'd-prefix',
    content: `${prefix}正在检查日志`,
  };
  filter.record(historyFrame, historyFrame.content);
  assert.equal(filter.getHistory('d-prefix')[0].text, historyFrame.content, 'history keeps the real spoken text');
  const decision = await filter.decide({ ...historyFrame, content: `${prefix}完全无关的进展` });
  assert.deepEqual(decision, { action: 'pass' });
  assert.equal(calls.length, 0, 'the shared fixed prefix alone must not trigger a model call');
});

test('prevoice input cap: newText over 8000 passes without a model call; oversized history/recentSpoken are trimmed oldest-first', async () => {
  // newText.text alone over the default 8000 code points -> pass, no model call.
  {
    const { model, calls } = makeModel(() => summarizeResult('甲'.repeat(10)));
    const { filter } = makeFilter({ model });
    const decision = await filter.decide(finalFrame({ content: '甲'.repeat(8001) }));
    assert.deepEqual(decision, { action: 'pass' });
    assert.equal(calls.length, 0);
    assert.equal(filter.getLastDecisionMetadata().reasonCode, 'input-too-long');
  }
  // Whole serialized input over maxInputChars -> drop oldest taskHistory /
  // recentSpoken entries until it fits, then call the model.
  {
    const historyEntries = [];
    let clock = 1_700_000_000_000;
    const recentSpoken = Array.from({ length: 6 }, (_, i) => ({
      at: 1_699_000_000_000 + i,
      text: `旧播报${i}：${'丙'.repeat(300)}`,
    }));
    const { model, calls } = makeModel(() => passResult());
    const filter = createPreVoiceFilter({
      getMode: () => 'on',
      getReviewModel: () => model,
      getRecentSpoken: () => recentSpoken,
      now: () => (clock += 7),
      maxInputChars: 3000,
    });
    for (let i = 0; i < 5; i += 1) {
      const text = `旧历史${i}：${'乙'.repeat(300)}`;
      historyEntries.push(text);
      filter.record({ kind: 'progress', status: 'running', delegationId: 'd-cap', content: text }, text);
    }
    const content = `旧历史4：${'乙'.repeat(300)}${'甲'.repeat(1600)}`;
    const decision = await filter.decide({
      kind: 'progress',
      status: 'running',
      delegationId: 'd-cap',
      content,
    });
    assert.deepEqual(decision, { action: 'pass' }, 'the model answered pass');
    assert.equal(calls.length, 1);
    const user = JSON.parse(calls[0].user);
    assert.ok(Array.from(calls[0].user).length <= 3000, 'serialized model input must respect the cap');
    assert.equal(user.newText.text, content);
    assert.equal(user.recentSpoken.length, 0, 'oldest recentSpoken entries were dropped');
    assert.ok(user.taskHistory.length > 0 && user.taskHistory.length < 5, 'some oldest taskHistory entries were dropped');
    assert.match(user.taskHistory[user.taskHistory.length - 1].text, /^旧历史4：/);
  }
  // Even the bare frame over the cap -> pass without a model call.
  {
    const { model, calls } = makeModel(() => passResult());
    const { filter } = makeFilter({ model, maxInputChars: 500 });
    const decision = await filter.decide(finalFrame({ content: '甲'.repeat(2100) }));
    assert.deepEqual(decision, { action: 'pass' });
    assert.equal(calls.length, 0);
    assert.equal(filter.getLastDecisionMetadata().reasonCode, 'input-too-long');
  }
});

test('prevoice cache key includes the history version: a cached drop is not reused after history changes', async () => {
  const content = '甲'.repeat(2100);
  const { model, calls } = makeModel((_input, index) => (
    index === 0 ? dedupResult('no_new_info') : passResult()
  ));
  const { filter } = makeFilter({ model });
  const frame = { kind: 'progress', status: 'running', delegationId: 'd-cachever', content };
  filter.record(frame, content);
  assert.deepEqual(await filter.decide(frame), { action: 'drop', reasonCode: 'no_new_info' });
  assert.equal(calls.length, 1);
  for (let i = 0; i < 20; i += 1) {
    filter.record(
      { kind: 'progress', status: 'running', delegationId: 'd-cachever', content: `其他 ${i}` },
      `其他 ${i}`,
    );
  }
  assert.deepEqual(await filter.decide(frame), { action: 'pass' });
  assert.equal(calls.length, 2, 'history version change must invalidate the cached drop');
});

test('delegation pre-voice: per-run decide+accept is serialized so a slow decide cannot land after a faster one', async () => {
  let releaseSlow;
  const gate = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  const order = [];
  const recorded = [];
  const filter = {
    enabled: () => true,
    async decide(frame) {
      order.push(`decide:${frame.content}`);
      if (frame.content === '慢进度') await gate;
      order.push(`decided:${frame.content}`);
      return { action: 'pass' };
    },
    record(frame, sentText) {
      recorded.push({ frame: structuredClone(frame), sentText });
    },
  };
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-order', objective: 'x' });
  await flushManager(h.manager);
  const call = h.executor.calls[0];
  const first = call.reportProgress('慢进度', { spoken: true });
  const second = call.reportProgress('快进度', { spoken: true });
  assert.equal(typeof first.then, 'function');
  assert.equal(typeof second.then, 'function');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['decide:慢进度'], 'the second frame waits for the first decide to finish');
  releaseSlow();
  assert.equal(await first, true);
  assert.equal(await second, true);
  await flushManager(h.manager);
  assert.deepEqual(order, ['decide:慢进度', 'decided:慢进度', 'decide:快进度', 'decided:快进度']);
  assert.deepEqual(h.outbox.all().map((frame) => frame.content), ['慢进度', '快进度']);
  assert.deepEqual(recorded.map((entry) => entry.sentText), ['慢进度', '快进度']);
  h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
  await flushManager(h.manager);
});

test('delegation pre-voice: a priority notice clears held spoken progress so it is never spoken or recorded', async () => {
  const { filter, recorded } = makeRecordingFilter(() => ({ action: 'pass' }));
  const h = setupDelegation({ preVoiceFilter: filter, spokenProgressHoldMs: 150 });
  try {
    h.connection.emit('delegation-created', { delegationId: 'dlg-hold-prio', objective: 'x' });
    await flushManager(h.manager);
    const call = h.executor.calls[0];
    assert.equal(await call.reportProgress('缓冲中的旧进度', { spoken: true }), true);
    await flushManager(h.manager);
    assert.equal(h.outbox.all().some((frame) => frame.content === '缓冲中的旧进度'), false, 'held, not persisted yet');
    const priority = await call.reportProgress('需要审批：工具 X 请求执行', {
      spoken: true,
      priority: true,
      noticeKind: 'approval',
      noticeKey: 'interaction:approval:r-hold',
    });
    assert.equal(priority, true, 'approval bypasses the pre-voice filter and is accepted without waiting for a decide');
    await flushManager(h.manager);
    await new Promise((resolve) => setTimeout(resolve, 220));
    await flushManager(h.manager);
    assert.deepEqual(h.outbox.all().map((frame) => frame.content), ['需要审批：工具 X 请求执行']);
    assert.equal(recorded.some((entry) => entry.sentText === '缓冲中的旧进度'), false, 'a discarded held frame is never recorded');
    h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
    await flushManager(h.manager);
  } finally {
    h.manager.dispose();
  }
});

test('delegation pre-voice: an in-flight non-priority decide is dropped when a priority notice arrives', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const decided = [];
  const recorded = [];
  const filter = {
    enabled: () => true,
    async decide(frame) {
      decided.push(frame);
      if (frame.kind === 'progress' && frame.content === '在途旧进度') await gate;
      return { action: 'pass' };
    },
    record(frame, sentText) {
      recorded.push({ frame: structuredClone(frame), sentText });
    },
  };
  const h = setupDelegation({ preVoiceFilter: filter });
  try {
    h.connection.emit('delegation-created', { delegationId: 'dlg-preempt', objective: 'x' });
    await flushManager(h.manager);
    const call = h.executor.calls[0];
    const oldReport = call.reportProgress('在途旧进度', { spoken: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(decided.length, 1);
    assert.equal(
      await call.reportProgress('需要审批：工具 Y 请求执行', {
        spoken: true,
        priority: true,
        noticeKind: 'approval',
        noticeKey: 'interaction:approval:r-preempt',
      }),
      true,
    );
    await flushManager(h.manager);
    release();
    assert.equal(await oldReport, false, 'the preempted decision must report not accepted');
    await flushManager(h.manager);
    assert.deepEqual(h.outbox.all().map((frame) => frame.content), ['需要审批：工具 Y 请求执行']);
    assert.equal(recorded.some((entry) => entry.sentText === '在途旧进度'), false, 'a preempted frame is never recorded');
    const task = h.tasks.all().find((entry) => entry.delegationId === 'dlg-preempt');
    assert.equal(task.progress.some((entry) => entry.text === '在途旧进度'), false, 'a preempted frame never enters task.progress');
    h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
    await flushManager(h.manager);
  } finally {
    h.manager.dispose();
  }
});

test('delegation pre-voice: a frame whose outbox.append fails is never recorded in history', async () => {
  // progress append failure
  {
    const { filter, recorded } = makeRecordingFilter(() => ({ action: 'pass' }));
    const h = setupDelegation({ preVoiceFilter: filter });
    try {
      h.outbox.failAppend = true;
      h.connection.emit('delegation-created', { delegationId: 'dlg-fail-progress', objective: 'x' });
      await flushManager(h.manager);
      const call = h.executor.calls[0];
      assert.equal(await call.reportProgress('会被落盘失败的进度', { spoken: true }), true);
      await flushManager(h.manager);
      assert.equal(h.outbox.all().length, 0);
      assert.equal(recorded.length, 0, 'append failure must not record spoken history');
      h.outbox.failAppend = false;
      call.resolve({ status: 'completed', result: 'done' });
      await flushManager(h.manager);
    } finally {
      h.manager.dispose();
    }
  }
  // final append failure
  {
    const { filter, recorded } = makeRecordingFilter(() => ({ action: 'pass' }));
    const h = setupDelegation({ preVoiceFilter: filter, finalAppendMaxAttempts: 1 });
    try {
      h.outbox.failAppend = true;
      h.connection.emit('delegation-created', { delegationId: 'dlg-fail-final', objective: 'x' });
      await flushManager(h.manager);
      h.executor.calls[0].resolve({ status: 'completed', result: '最终结果落盘失败' });
      await flushManager(h.manager);
      assert.equal(recorded.length, 0, 'final append failure must not record spoken history');
      assert.equal(h.outbox.all().length, 0);
    } finally {
      h.manager.dispose();
    }
  }
});

test('delegation pre-voice: a hanging final decide does not block the persistence chain and drain cancels it to pass', async () => {
  let decideStarted;
  const started = new Promise((resolve) => {
    decideStarted = resolve;
  });
  const filter = {
    enabled: () => true,
    decide() {
      decideStarted();
      return new Promise(() => {});
    },
    record() {},
  };
  const h = setupDelegation({ preVoiceFilter: filter });
  try {
    h.connection.emit('delegation-created', { delegationId: 'dlg-final-hang', objective: 'x' });
    await flushManager(h.manager);
    h.executor.calls[0].resolve({ status: 'completed', result: '最终原文待定' });
    await started;
    const flushed = await Promise.race([
      h.manager.flush().then(() => 'flushed'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 250)),
    ]);
    assert.equal(flushed, 'flushed', 'the final decide runs outside the serialised persistence chain');
    await h.manager.drain(1000);
    await h.manager.flush();
    const frames = h.outbox.all();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].content, '最终原文待定');
    assert.equal(frames[0].status, 'completed');
  } finally {
    h.manager.dispose();
  }
});

test('delegation: task-created receipt and approval/question notices never call decide', async () => {
  const { filter, decided, recorded } = makeRecordingFilter(() => ({ action: 'pass' }));
  const h = setupDelegation({ preVoiceFilter: filter, taskCreatedReceipt: true });
  h.connection.emit('delegation-created', { delegationId: 'dlg-bypass', objective: 'x' });
  await flushManager(h.manager);
  // Receipt is scheduled asynchronously; report approval + question notices.
  const approval = h.executor.calls[0].reportProgress('需要审批：工具 X 请求执行。语音不能代答审批。', {
    spoken: true,
    priority: true,
    noticeKind: 'approval',
    noticeKey: 'interaction:approval:req-1',
  });
  assert.equal(await approval, true);
  const question = h.executor.calls[0].reportProgress('需要用户回答的问题（requestId: req-2）。', {
    spoken: true,
    priority: true,
    noticeKind: 'question',
    noticeKey: 'interaction:question:req-2',
  });
  assert.equal(await question, true);
  await flushManager(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: '最终结果' });
  await flushManager(h.manager);

  assert.equal(decided.length, 1, 'only the final frame may call decide');
  assert.equal(decided[0].kind, 'final');
  const contents = h.outbox.all().map((frame) => frame.content);
  assert.ok(contents.some((text) => text.startsWith('系统回执：任务已创建。')), 'receipt still sent');
  assert.ok(contents.some((text) => text.includes('需要审批')), 'approval notice still sent');
  assert.ok(contents.some((text) => text.includes('需要用户回答的问题')), 'question notice still sent');
  for (const frame of decided) {
    assert.equal(frame.content.includes('任务已创建'), false);
    assert.equal(frame.content.includes('审批'), false);
    assert.equal(frame.content.includes('回答的问题'), false);
  }
  assert.deepEqual(recorded.map((entry) => entry.frame.kind), ['final'], 'receipt/approval/question are not recorded as task history');
});

test('delegation: throwing port / invalid decision / shadow / malformed decision all send the original', async () => {
  const scenarios = [
    {
      name: 'throws',
      filter: { enabled: () => true, decide: async () => { throw new Error('port exploded'); }, record() {} },
    },
    {
      name: 'invalid rewrite (empty content)',
      filter: { enabled: () => true, decide: async () => ({ action: 'rewrite', content: '   ', summarized: true }), record() {} },
    },
    {
      name: 'shadow',
      filter: { enabled: () => true, decide: async () => ({ action: 'shadow', would: 'rewrite', reasonCode: 'too_long' }), record() {} },
    },
    {
      name: 'garbage',
      filter: { enabled: () => true, decide: async () => null, record() {} },
    },
  ];
  for (const scenario of scenarios) {
    const h = setupDelegation({ preVoiceFilter: scenario.filter });
    h.connection.emit('delegation-created', { delegationId: `dlg-${scenario.name}`, objective: 'x' });
    await flushManager(h.manager);
    h.executor.calls[0].resolve({ status: 'completed', result: '原始最终结果' });
    await flushManager(h.manager);
    const frames = h.outbox.all();
    assert.equal(frames.length, 1, scenario.name);
    assert.equal(frames[0].content, '原始最终结果', scenario.name);
    assert.equal(h.connection.sent.length, 1, scenario.name);
  }
});

test('delegation: shadow sends the original and still records the sent text', async () => {
  const { filter, recorded } = makeRecordingFilter(() => ({
    action: 'shadow',
    would: 'rewrite',
    reasonCode: 'too_long',
  }));
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-shadow', objective: 'x' });
  await flushManager(h.manager);
  h.executor.calls[0].resolve({ status: 'completed', result: '影子模式原文' });
  await flushManager(h.manager);
  const frames = h.outbox.all();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].content, '影子模式原文');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].sentText, '影子模式原文');
});

test('delegation + real filter: record writes history that later similar progress is deduped against', async () => {
  const { model, calls } = makeModel(() => dedupResult('no_new_info'));
  const { filter } = makeFilter({ model });
  const h = setupDelegation({ preVoiceFilter: filter });
  h.connection.emit('delegation-created', { delegationId: 'dlg-hist', objective: 'x' });
  await flushManager(h.manager);
  // First progress: short + no history -> prescreen pass, no model call, recorded.
  const first = h.executor.calls[0].reportProgress('《周报汇总》任务仍在运行，完成后会播报完整结果。', { spoken: true });
  assert.equal(await first, true);
  await flushManager(h.manager);
  assert.equal(calls.length, 0, 'first short progress must not call the model');
  assert.equal(filter.getHistory('dlg-hist').length, 1);
  // Second progress: similar to the recorded history -> model asked -> dedup verified.
  const second = h.executor.calls[0].reportProgress('《周报汇总》任务仍在运行，完成后将播报完整结果。', { spoken: true });
  assert.equal(await second, false);
  await flushManager(h.manager);
  assert.equal(calls.length, 1);
  const contents = h.outbox.all().map((frame) => frame.content);
  assert.deepEqual(contents, ['《周报汇总》任务仍在运行，完成后会播报完整结果。']);
  assert.equal(filter.getHistory('dlg-hist').length, 1, 'a dropped frame is not recorded');
  h.executor.calls[0].resolve({ status: 'completed', result: 'done' });
  await flushManager(h.manager);
});
