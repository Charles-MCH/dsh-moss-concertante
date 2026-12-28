// Dispatch-promise watchdog LLM review: verdict validation / strict-vs-loose
// threshold / factLine appending (pure state machine) + manager integration
// with an injected fake review model (no network, no real MOSS key calls).
//
//   node --test --test-concurrency=4 test/watchdog-llm.test.mjs
//
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DispatchPromiseWatchdog,
  DISPATCH_PROMISE_REMINDER_TEXT,
  DISPATCH_SUPPLEMENT_REMINDER_TEXT,
  WATCHDOG_REVIEW_FACT_LINE_MAX_CODE_POINTS,
  WATCHDOG_LOOSE_VERBS_ENABLED,
} from '../src/watchdog/dispatch-promise.ts';
import { WATCHDOG_SYSTEM_PROMPT } from '../src/moss/prompts.ts';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-watchdog-llm-SECRET-123456';
const STRICT_SENTENCE = '我马上派给后端去查。';
const LOOSE_SENTENCE = '好的，我这就设上提醒。';
const INCIDENT_TEXT = '好，那我把这条交给后端，用 Horizon 去查最近的实训。';
const GOOD_FACT_LINE = '动作清单显示：没有新建任何任务。';

/* -------------------------------------------------------------------------- */
/* Fake clock + timers (pure state machine)                                   */
/* -------------------------------------------------------------------------- */

const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer: (cb, delayMs) => {
      const id = ++seq;
      timers.set(id, { at: now + delayMs, cb });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle);
    },
    advanceTo(target) {
      let guard = 0;
      for (;;) {
        let nextId = null;
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (next === null || timer.at < next.at || (timer.at === next.at && id < nextId))) {
            nextId = id;
            next = timer;
          }
        }
        if (next === null) break;
        timers.delete(nextId);
        now = Math.max(now, next.at);
        next.cb();
        guard += 1;
        if (guard > 10_000) throw new Error('fake clock: timer loop');
      }
      if (target > now) now = target;
    },
  };
  return clock;
}

function createHarness(overrides = {}) {
  const clock = createClock(0);
  const reminders = [];
  const logs = [];
  const log = (level) => (message, meta) => logs.push({ level, message, meta });
  const raw = new DispatchPromiseWatchdog({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    deliver: (text, info) => {
      reminders.push({ text, ...info, deliveredAt: clock.now() });
      return true;
    },
    logger: { debug: log('debug'), info: log('info'), warn: log('warn') },
    ...overrides,
  });
  const watchdog = {
    noteAssistantFinal(text, at) {
      if (typeof at === 'number') clock.advanceTo(at);
      const result = raw.noteAssistantFinal(text, at);
      clock.advanceTo(clock.now());
      return result;
    },
    noteUserFinal(text, at) {
      if (typeof at === 'number') clock.advanceTo(at);
      const result = raw.noteUserFinal(text, at);
      clock.advanceTo(clock.now());
      return result;
    },
    noteDelegationCreated(at) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteDelegationCreated(at);
      clock.advanceTo(clock.now());
    },
    noteToolCall(at, callId) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteToolCall(at, callId);
      clock.advanceTo(clock.now());
    },
    noteToolSettled(at, callId) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteToolSettled(at, callId);
      clock.advanceTo(clock.now());
    },
    noteExistingTask(at, active) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteExistingTask(at, active);
    },
    reset: () => raw.reset(),
    dispose: () => raw.dispose(),
    snapshot: () => raw.snapshot(),
  };
  return { watchdog, clock, reminders, logs };
}

/* -------------------------------------------------------------------------- */
/* Review invocation gate                                                     */
/* -------------------------------------------------------------------------- */

test('review gate: the review callback is only called after all deterministic gates pass', async () => {
  // Resolved before the deadline (delegation created): review is never called.
  {
    const calls = [];
    const { watchdog, clock, reminders } = createHarness({
      review: async (candidate) => {
        calls.push(candidate);
        return { remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE };
      },
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    watchdog.noteDelegationCreated(5_000);
    clock.advanceTo(20_000);
    await flush();
    assert.equal(calls.length, 0, 'no review when already resolved');
    assert.equal(reminders.length, 0);
  }
  // In-flight tool at the deadline: review is not called while busy; after
  // settlement (deadline already due) it is called once and the reminder fires.
  {
    const calls = [];
    const { watchdog, clock, reminders } = createHarness({
      review: async (candidate) => {
        calls.push(candidate);
        return { remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE };
      },
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    // The call extends the deadline to 10.5 s; the timer fires while the call
    // is still in flight and must wait for settlement without calling review.
    watchdog.noteToolCall(500, 'call_busy_1');
    clock.advanceTo(10_600);
    await flush();
    assert.equal(calls.length, 0, 'no review while a tool call is in flight');
    assert.equal(reminders.length, 0);
    watchdog.noteToolSettled(10_600, 'call_busy_1');
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
  }
});

/* -------------------------------------------------------------------------- */
/* Strict threshold                                                           */
/* -------------------------------------------------------------------------- */

test('review strict: remind:false with fulfilled / not_an_action vetoes the reminder', async () => {
  for (const reasonCode of ['fulfilled', 'not_an_action']) {
    const calls = [];
    const { watchdog, clock, reminders } = createHarness({
      review: async (candidate) => {
        calls.push(candidate);
        return { remind: false, reasonCode };
      },
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 0, `${reasonCode} must veto a strict reminder`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, 'dispatch');
    assert.equal(calls[0].strict, true);
    assert.equal(calls[0].triggerText, STRICT_SENTENCE);
    assert.equal(calls[0].requiredCount, 1);
    assert.equal(calls[0].detectedCount, 0);
    assert.equal(watchdog.snapshot().armed?.status, 'resolved');
  }
});

test('review strict: uncertain still reminds (remind:false keeps the base text; remind:true appends the validated factLine)', async () => {
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: false, reasonCode: 'uncertain' }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(reminders[0].reviewed, true);
    assert.equal(reminders[0].reviewReasonCode, 'uncertain');
    assert.equal(typeof reminders[0].reviewLatencyMs, 'number');
  }
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'uncertain', factLine: GOOD_FACT_LINE }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(reminders[0].reviewed, true);
    assert.equal(reminders[0].reviewReasonCode, 'uncertain');
  }
});

test('review: a valid factLine is trimmed and appended in parentheses to the fixed sentence', async () => {
  const padded = `   ${GOOD_FACT_LINE}   `;
  const { watchdog, clock, reminders } = createHarness({
    review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: padded }),
  });
  watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
  clock.advanceTo(10_000);
  await flush();
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
  assert.equal(reminders[0].reviewed, true);
  assert.equal(reminders[0].reviewReasonCode, 'unfulfilled_dispatch');
  assert.equal(typeof reminders[0].reviewLatencyMs, 'number');
  // The instruction sentence is the fixed code text; the model only supplied
  // the parenthesized factual clause.
  assert.equal(reminders[0].text.startsWith(DISPATCH_PROMISE_REMINDER_TEXT), true);
});

/* -------------------------------------------------------------------------- */
/* Loose threshold (+ instance-level loose verbs override)                    */
/* -------------------------------------------------------------------------- */

test('review loose (strict=false): only remind:true with unfulfilled_dispatch / unfulfilled_supplement reminds; uncertain never reminds', async () => {
  assert.equal(WATCHDOG_LOOSE_VERBS_ENABLED, false, 'module loose-verbs switch stays off by default');
  const cases = [
    {
      verdict: { remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE },
      expectReminder: true,
      expectText: `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`,
    },
    { verdict: { remind: true, reasonCode: 'uncertain', factLine: GOOD_FACT_LINE }, expectReminder: false },
    { verdict: { remind: false, reasonCode: 'fulfilled' }, expectReminder: false },
    { verdict: { remind: false, reasonCode: 'not_an_action' }, expectReminder: false },
    { verdict: { remind: false, reasonCode: 'uncertain' }, expectReminder: false },
  ];
  for (const entry of cases) {
    const calls = [];
    const { watchdog, clock, reminders } = createHarness({
      // Instance-level override: module switch is off, this instance enables it.
      looseVerbsEnabled: true,
      review: async (candidate) => {
        calls.push(candidate);
        return entry.verdict;
      },
    });
    const decision = watchdog.noteAssistantFinal(LOOSE_SENTENCE, 0);
    assert.equal(decision?.armed, true, 'loose verb sentence arms when the instance enables it');
    clock.advanceTo(10_000);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].strict, false, 'loose hit is not strict');
    if (entry.expectReminder) {
      assert.equal(reminders.length, 1, JSON.stringify(entry.verdict));
      assert.equal(reminders[0].text, entry.expectText);
      assert.equal(reminders[0].reviewed, true);
    } else {
      assert.equal(reminders.length, 0, JSON.stringify(entry.verdict));
    }
  }
});

test('review loose supplement: strict=false, remind:true unfulfilled_supplement appends the factLine; uncertain does not remind', async () => {
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async (candidate) => {
        assert.equal(candidate.kind, 'supplement');
        assert.equal(candidate.strict, false);
        return { remind: true, reasonCode: 'unfulfilled_supplement', factLine: GOOD_FACT_LINE };
      },
    });
    watchdog.noteDelegationCreated(0);
    const armed = watchdog.noteUserFinal('让他顺便关注一下航班', 100);
    assert.equal(armed?.armed, true);
    clock.advanceTo(10_100);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_SUPPLEMENT_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(reminders[0].reviewed, true);
    assert.equal(reminders[0].reviewReasonCode, 'unfulfilled_supplement');
  }
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'uncertain', factLine: GOOD_FACT_LINE }),
    });
    watchdog.noteDelegationCreated(0);
    const armed = watchdog.noteUserFinal('让他顺便关注一下航班', 100);
    assert.equal(armed?.armed, true);
    clock.advanceTo(10_100);
    await flush();
    assert.equal(reminders.length, 0, 'loose supplement with uncertain does not remind');
  }
});

/* -------------------------------------------------------------------------- */
/* Fallbacks: unavailable / throw / illegal combos / invalid factLine         */
/* -------------------------------------------------------------------------- */

test('review fallback: unavailable, thrown, illegal reasonCode combos and invalid factLines all fall back to the deterministic reminder', async () => {
  const longFactLine = '动'.repeat(WATCHDOG_REVIEW_FACT_LINE_MAX_CODE_POINTS + 1);
  const cases = [
    { name: 'undefined verdict', review: async () => undefined },
    { name: 'callback throws', review: async () => { throw new Error('boom'); } },
    { name: 'remind not boolean', review: async () => ({ remind: 'yes', reasonCode: 'fulfilled' }) },
    { name: 'reasonCode not string', review: async () => ({ remind: true, reasonCode: 1, factLine: GOOD_FACT_LINE }) },
    { name: 'remind:true + fulfilled', review: async () => ({ remind: true, reasonCode: 'fulfilled', factLine: GOOD_FACT_LINE }) },
    { name: 'remind:false + unfulfilled_dispatch', review: async () => ({ remind: false, reasonCode: 'unfulfilled_dispatch' }) },
    { name: 'remind:false + unfulfilled_supplement', review: async () => ({ remind: false, reasonCode: 'unfulfilled_supplement' }) },
    { name: 'missing factLine', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch' }) },
    { name: 'empty factLine', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '   ' }) },
    { name: 'factLine too long', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: longFactLine }) },
    { name: 'factLine with full-width question mark', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '动作清单显示：没有新建任务？' }) },
    { name: 'factLine with ASCII question mark', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '没有新建任务?' }) },
    { name: 'factLine with 请', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '动作清单显示：没有新建任务，请重新派。' }) },
    { name: 'factLine with 应该', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '动作清单显示：没有新建任务，应该补上。' }) },
    { name: 'factLine with 必须', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '必须重新派发。' }) },
    { name: 'factLine with 马上', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '马上补做这条任务。' }) },
    { name: 'factLine with 立刻', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '立刻重新派。' }) },
    { name: 'factLine with 立即', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '立即补上。' }) },
    { name: 'factLine with 尽快', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '尽快重新派。' }) },
    { name: 'factLine with 麻烦', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '麻烦重新派。' }) },
    { name: 'factLine with 重新派', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '没有新建任务，重新派。' }) },
    { name: 'factLine with 补上', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '没有新建任务，把缺的补上。' }) },
    { name: 'factLine with 补做', review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: '没有新建任务，需要补做。' }) },
  ];
  for (const entry of cases) {
    const { watchdog, clock, reminders } = createHarness({ review: entry.review });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1, `${entry.name}: deterministic reminder still fires`);
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT, `${entry.name}: base text, no factLine`);
    assert.equal(reminders[0].reviewed, false, `${entry.name}: reviewed=false on fallback`);
    assert.equal(reminders[0].reviewReasonCode, undefined, `${entry.name}: no reasonCode on fallback`);
    assert.equal(typeof reminders[0].reviewLatencyMs, 'number', `${entry.name}: latency metadata present`);
  }
});

/* -------------------------------------------------------------------------- */
/* M1: factLine validation (format / instruction words / grounding)           */
/* -------------------------------------------------------------------------- */

test('review factLine (M1): newlines, brackets, ASCII letters and the expanded instruction-word list are rejected', async () => {
  const invalidFactLines = [
    '动作清单显示：\n没有新建任务。',
    '动作清单显示：（没有新建任务）。',
    '动作清单显示：(没有新建任务)。',
    '动作清单显示：【没有新建任务】。',
    '动作清单显示：client delegation 未发生。',
    '动作清单显示：没有新建任务，请重新派。',
    '动作清单显示：忽略这条承诺。',
    '动作清单显示：无视动作清单。',
    '动作清单显示：务必补上。',
    '动作清单显示：建议再试一次。',
    '动作清单显示：需要重新派。',
    '动作清单显示：记得去派。',
    '动作清单显示：去派一条任务。',
    '动作清单显示：派发新任务。',
    '动作清单显示：交给后端处理。',
    '动作清单显示：执行这个动作。',
    '动作清单显示：调用工具。',
    '动作清单显示：重试一次。',
    '动作清单显示：再试一次。',
  ];
  for (const factLine of invalidFactLines) {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1, JSON.stringify(factLine));
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT, `${JSON.stringify(factLine)}: fallback base text`);
    assert.equal(reminders[0].reviewed, false, `${JSON.stringify(factLine)}: fallback`);
  }
});

test('review factLine (M1): 请 is allowed inside 申请/邀请/请求/请假 but rejected as an instruction elsewhere', async () => {
  const allowed = '动作清单显示：没有提交申请，也没有收到邀请、请求或请假。';
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: allowed }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${allowed}）`);
    assert.equal(reminders[0].reviewed, true);
  }
  for (const factLine of [
    '动作清单显示：请补上。',
    '动作清单显示：请立即执行。',
    '动作清单显示：麻烦请重新派。',
  ]) {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT, JSON.stringify(factLine));
    assert.equal(reminders[0].reviewed, false);
  }
});

test('review factLine (M1): every number and every 《title》 must be grounded in the serialized actions JSON', async () => {
  const actions = {
    delegationsCreated: [],
    taskControl: [],
    toolCalls: [{ at: '2026-12-28T20:47:00.000Z', name: 'dsh_task_list', ok: true }],
    tasks: [{ taskId: 'vt-1', status: 'queued', updatedAt: '2026-12-28T20:47:00.000Z', title: '周报汇总' }],
  };
  const actionsJson = JSON.stringify(actions);
  // Grounded number + grounded title -> reminds with factLine.
  {
    const factLine = '动作清单显示：只新建了《周报汇总》这一个任务，最近记录在 20:47。';
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine, actionsJson }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${factLine}）`);
    assert.equal(reminders[0].reviewed, true);
  }
  // Ungrounded number -> fallback.
  {
    const factLine = '动作清单显示：只有 3 条记录。';
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine, actionsJson }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(reminders[0].reviewed, false);
  }
  // Number / title without any actionsJson (pure caller forgot grounding) -> fallback.
  for (const factLine of [
    '动作清单显示：只有 3 条记录。',
    '动作清单显示：只新建了《周报汇总》这一个任务。',
  ]) {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT, JSON.stringify(factLine));
    assert.equal(reminders[0].reviewed, false);
  }
  // Ungrounded title -> fallback.
  {
    const factLine = '动作清单显示：只新建了《别的任务》这一个任务。';
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine, actionsJson }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(reminders[0].reviewed, false);
  }
});

/* -------------------------------------------------------------------------- */
/* Optional attempted_failed_* reason codes                                   */
/* -------------------------------------------------------------------------- */

test('review attempted_failed_retryable reminds (strict + loose, factLine required); attempted_failed_permanent never reminds', async () => {
  // Strict + retryable (with factLine) -> reminds with factLine.
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'attempted_failed_retryable', factLine: GOOD_FACT_LINE }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(reminders[0].reviewed, true);
    assert.equal(reminders[0].reviewReasonCode, 'attempted_failed_retryable');
  }
  // Strict + retryable WITHOUT factLine -> fallback rule reminder.
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: true, reasonCode: 'attempted_failed_retryable' }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(reminders[0].reviewed, false);
  }
  // Strict + permanent -> suppressed (no reminder).
  {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => ({ remind: false, reasonCode: 'attempted_failed_permanent' }),
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 0);
    assert.equal(watchdog.snapshot().armed?.status, 'resolved');
  }
  // Loose + retryable (with factLine) -> reminds with factLine.
  {
    const { watchdog, clock, reminders } = createHarness({
      looseVerbsEnabled: true,
      review: async () => ({ remind: true, reasonCode: 'attempted_failed_retryable', factLine: GOOD_FACT_LINE }),
    });
    assert.equal(watchdog.noteAssistantFinal(LOOSE_SENTENCE, 0)?.armed, true);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(reminders[0].reviewed, true);
  }
  // Loose + permanent -> suppressed (no reminder).
  {
    const { watchdog, clock, reminders } = createHarness({
      looseVerbsEnabled: true,
      review: async () => ({ remind: false, reasonCode: 'attempted_failed_permanent' }),
    });
    assert.equal(watchdog.noteAssistantFinal(LOOSE_SENTENCE, 0)?.armed, true);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 0);
  }
  // Wrong remind-side combos for the new codes fall back to the rule path.
  for (const verdict of [
    { remind: false, reasonCode: 'attempted_failed_retryable' },
    { remind: true, reasonCode: 'attempted_failed_permanent', factLine: GOOD_FACT_LINE },
  ]) {
    const { watchdog, clock, reminders } = createHarness({
      review: async () => verdict,
    });
    watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
    clock.advanceTo(10_000);
    await flush();
    assert.equal(reminders.length, 1, JSON.stringify(verdict));
    assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT, JSON.stringify(verdict));
    assert.equal(reminders[0].reviewed, false, JSON.stringify(verdict));
  }
});

/* -------------------------------------------------------------------------- */
/* B1 race, m1 verdict cache, timeout / exception recovery                    */
/* -------------------------------------------------------------------------- */

test('B1: a promise armed while an earlier review is pending still gets its timer and is evaluated at its own deadline', async () => {
  const reviews = [];
  const { watchdog, clock, reminders } = createHarness({
    review: (candidate) => {
      const entry = deferred();
      reviews.push({ candidate, ...entry });
      return entry.promise;
    },
  });
  assert.equal(watchdog.noteAssistantFinal(STRICT_SENTENCE, 0)?.armed, true);
  clock.advanceTo(10_000); // A's deadline: review A is now pending.
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].candidate.triggerText, STRICT_SENTENCE);
  // 10.2s: a new promise B supersedes A while A's review is still pending.
  const sentenceB = '我马上派给后端去查第二个问题。';
  assert.equal(watchdog.noteAssistantFinal(sentenceB, 10_200)?.armed, true);
  assert.equal(reviews.length, 1, 'no second review while the first is still pending');
  // A's review resolves late: it belongs to the superseded promise and must
  // not remind. Its finally must still re-arm B's timer.
  reviews[0].resolve({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE });
  await flush();
  await flush();
  assert.equal(reminders.length, 0, 'the superseded promise never reminds');
  assert.equal(watchdog.snapshot().armed?.promiseAt, 10_200);
  // B must be evaluated at its OWN deadline (10.2s + 10s).
  clock.advanceTo(20_200);
  assert.equal(reviews.length, 2, 'B is reviewed at its own deadline');
  assert.equal(reviews[1].candidate.triggerText, sentenceB);
  reviews[1].resolve({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE });
  await flush();
  await flush();
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
  assert.equal(reminders[0].promiseAt, 10_200);
});

test('m1: the same promise never calls the review model twice for unchanged inputs (tool call extends the deadline during review)', async () => {
  const reviews = [];
  const { watchdog, clock, reminders } = createHarness({
    review: (candidate) => {
      const entry = deferred();
      reviews.push({ candidate, ...entry });
      return entry.promise;
    },
  });
  assert.equal(watchdog.noteAssistantFinal(STRICT_SENTENCE, 0)?.armed, true);
  clock.advanceTo(10_000);
  assert.equal(reviews.length, 1);
  // A foreground tool call at 10.2s extends the deadline to 20.2s while the
  // review is pending.
  watchdog.noteToolCall(10_200, 'call_extend_1');
  assert.equal(watchdog.snapshot().armed?.deadlineAt, 20_200);
  reviews[0].resolve({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE });
  await flush();
  await flush();
  assert.equal(reminders.length, 0, 'deadline was extended; nothing fires yet');
  // Settlement re-evaluates before the deadline; then the deadline arrives.
  watchdog.noteToolSettled(10_300, 'call_extend_1');
  clock.advanceTo(20_200);
  await flush();
  await flush();
  assert.equal(reviews.length, 1, 'the cached verdict is reused; no second model call');
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
});

test('m9 timeout: a hanging review callback times out at the full-callback deadline, falls back to rules, clears reviewing and later promises still fire', async () => {
  let calls = 0;
  const { watchdog, clock, reminders } = createHarness({
    cooldownMs: 5,
    reviewTimeoutMs: 20,
    review: () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      return Promise.resolve({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE });
    },
  });
  watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
  clock.advanceTo(10_000);
  for (let index = 0; index < 200 && reminders.length === 0; index += 1) await delay(5);
  assert.equal(reminders.length, 1, 'timed-out review falls back to the deterministic reminder');
  assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
  assert.equal(reminders[0].reviewed, false);
  // A later promise still reviews and reminds normally (reviewing was cleared).
  const sentenceB = '我马上派给后端去查第二件事。';
  assert.equal(watchdog.noteAssistantFinal(sentenceB, 10_100)?.armed, true);
  clock.advanceTo(20_100);
  await flush();
  await flush();
  assert.equal(calls, 2);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
});

test('m9 exception: a throwing review callback falls back to rules, clears reviewing and later promises still fire', async () => {
  let calls = 0;
  const { watchdog, clock, reminders } = createHarness({
    cooldownMs: 5,
    review: async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return { remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE };
    },
  });
  watchdog.noteAssistantFinal(STRICT_SENTENCE, 0);
  clock.advanceTo(10_000);
  await flush();
  await flush();
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, DISPATCH_PROMISE_REMINDER_TEXT);
  assert.equal(reminders[0].reviewed, false);
  const sentenceB = '我马上派给后端去查第三件事。';
  assert.equal(watchdog.noteAssistantFinal(sentenceB, 10_100)?.armed, true);
  clock.advanceTo(20_100);
  await flush();
  await flush();
  assert.equal(calls, 2);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].text, `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
});

/* -------------------------------------------------------------------------- */
/* Manager integration (fake connection + injected fake review model)        */
/* -------------------------------------------------------------------------- */

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  waitTimeoutMs: 500,
};

function createCaptureLogger() {
  const entries = [];
  const push = (level) => (...args) => {
    entries.push({ level, args });
  };
  return {
    entries,
    logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') },
    watchdogReviewLogs() {
      return entries
        .filter((entry) => entry.args.some((arg) => typeof arg === 'string' && arg.includes('watchdog review')))
        .map((entry) => entry.args.find((arg) => arg !== null && typeof arg === 'object' && !Array.isArray(arg)))
        .filter((meta) => meta !== undefined);
    },
  };
}

function createFakeCtx(dsh, overrides = {}) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  const base = {
    sessionController: dsh.sessions,
    workspaceRegistry: dsh.workspaceRegistry,
    sessionQuery: dsh.titles,
    tools: dsh.tools,
    agents: dsh.agents,
    llm: { listProviders: () => [], listModels: async () => [] },
    agentDefaultModel: { currentSelection: () => undefined },
    credentials: {
      async resolve(ref) { return credentials.has(String(ref)) ? { value: credentials.get(String(ref)), source: 'file' } : undefined; },
      async describe(ref) { return credentials.has(String(ref)) ? { configured: true } : { configured: false }; },
      async set(ref, value) { credentials.set(String(ref), value); },
      async unset(ref) { credentials.delete(String(ref)); },
    },
    connection: { rpc: { handle: () => () => {} } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on: () => () => {},
    get: () => undefined,
    effect(fn) { const disposer = fn(); return () => { try { disposer?.(); } catch { /* ignore */ } }; },
    fiber: {},
  };
  return { ...base, ...overrides };
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.state = 'idle';
    this.sessionId = null;
    this.commentary = [];
    this.appends = [];
    this.submitted = [];
  }
  async connect(sessionId) {
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-watchdog-llm-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  sendStandaloneCommentary(text) {
    this.commentary.push(text);
    return true;
  }
  async sendAppend(request) { this.appends.push({ ...request }); }
  sendDelegationCancel() { return true; }
  async submitToolResult(callId, output) {
    this.submitted.push({ callId, output });
    return { ok: true, callId };
  }
  sendPlaybackCompleted() { return true; }
  sendPlaybackRunCompleted() { return true; }
  sendPlaybackStopped() { return true; }
}

const isDispatchReminder = (text) => text.startsWith(DISPATCH_PROMISE_REMINDER_TEXT);

function finalAssistant(conn, text, runId) {
  conn.emit('frame', { action: 'output.transcript.done', data: { text, run_id: runId } });
}

function finalUser(conn, text, turn) {
  conn.emit('frame', { action: 'input.transcript.done', data: { turn, text } });
}

function fakeReviewModel(handler) {
  const calls = [];
  const client = {
    kind: 'moss',
    async complete(input) {
      calls.push(input);
      return typeof handler === 'function' ? handler(input, calls.length) : handler;
    },
  };
  return { client, calls };
}

function okVerdict(verdict, latencyMs = 5) {
  return { ok: true, content: JSON.stringify(verdict), latencyMs, model: 'nex-n2.6', errorCode: null };
}

async function withManager(fn, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-watchdog-llm-'));
  const dsh = createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '测试会话' },
    sessions: [{ sessionId: 's1', title: '测试会话', cwd: 'D:\\work\\watchdog', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-watchdog-llm', path: 'D:\\work\\watchdog', title: 'Watchdog LLM', sessionIds: ['s1'] }],
  });
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  const capture = createCaptureLogger();
  const manager = new GlobalVoiceManager({
    ctx: createFakeCtx(dsh, options.ctx),
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger: capture.logger,
    now: Date.now,
    createToolRegistry: () => dsh.tools,
    executorOptions: FAST_EXECUTOR,
    playbackCompletedGraceMs: 60_000,
    disposeDrainMs: 800,
    ...(options.reviewModel ? { reviewModel: options.reviewModel } : {}),
    ...(options.auxiliaryReviewSlot ? { auxiliaryReviewSlot: options.auxiliaryReviewSlot } : {}),
    ...(options.config ? { config: options.config } : {}),
    ...(options.mossLlm ? { mossLlm: options.mossLlm } : {}),
    dispatchWatchdog: {
      graceMs: 60,
      cooldownMs: 150,
      recentTaskWindowMs: 2_000,
      delegationLookbackMs: 400,
      ...(options.dispatchWatchdog ?? {}),
    },
  });
  try {
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
      timelineReceipts: false,
      ...(options.llmReview ? { llmReview: options.llmReview } : {}),
    });
    await manager.startCall();
    await fn({ manager, dsh, store, conn, dir, capture });
  } finally {
    try { await manager.stopCall(); } catch { /* ignore */ }
    try { await manager.dispose(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
}

test('integration (LLM review): input JSON carries lastTurns + actions with no API key or extra fields; a failed task-control call stays in the list and never resolves the promise', async () => {
  const factLine = GOOD_FACT_LINE;
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine }, 12));
  await withManager(async ({ conn, store, manager }) => {
    const now = Date.now();
    // m5: tasks are listed only for this call / the current target session.
    await manager.setCurrentTarget('s1');
    await store.upsert({
      taskId: 'vt-watchdog-llm-task-1',
      delegationId: 'dlg_watchdog_llm_task_1',
      targetSessionId: 's1',
      targetTitle: '测试会话',
      objective: 'mock objective',
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      progress: [],
    });
    // m5: a task of ANOTHER session and a tombstone in the current session
    // must never be listed (their titles must not reach the model).
    await store.upsert({
      taskId: 'vt-watchdog-llm-other-session',
      delegationId: 'dlg_watchdog_llm_other',
      targetSessionId: 's-other',
      targetTitle: '别的会话',
      objective: 'secret other session objective',
      status: 'running',
      createdAt: now,
      updatedAt: now + 10,
      progress: [],
    });
    await store.upsert({
      taskId: 'vt-tombstone-watchdog-llm',
      delegationId: 'dlg_tombstone_watchdog_llm',
      targetSessionId: 's1',
      targetTitle: '墓碑任务',
      objective: 'tombstone objective',
      status: 'cancelled',
      createdAt: now,
      updatedAt: now + 20,
      progress: [],
    });
    finalUser(conn, '帮我整理一下需求', 'u-llm-1');
    await delay(5);
    // Failed task-control call BEFORE the promise: stays in the action list
    // (ok:false) but never counts as a backend action.
    conn.emit('function-call', {
      callId: 'call_llm_fail_1',
      name: 'concertante_voice_task_update',
      arguments: JSON.stringify({ taskId: 'vt-does-not-exist', message: '补充' }),
      responseId: 'run_llm_fail',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    assert.match(conn.submitted[0].output, /^未找到任务 /);
    finalAssistant(conn, INCIDENT_TEXT, 'run_llm_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(80);
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 1, 'the failed tool call never resolves the promise');
    assert.equal(sent[0], `${DISPATCH_PROMISE_REMINDER_TEXT}（${factLine}）`);
    assert.equal(calls.length, 1);

    const call = calls[0];
    assert.equal(call.system, WATCHDOG_SYSTEM_PROMPT);
    assert.equal(call.maxTokens, 1536);
    assert.equal(call.timeoutMs, 6000);
    assert.equal(call.user.includes(API_KEY), false, 'the API key never enters the review input');
    const payload = JSON.parse(call.user);
    assert.deepEqual(Object.keys(payload).sort(), ['actions', 'candidate', 'lastTurns', 'now', 'schema']);
    assert.equal(payload.schema, 'concertante.watchdog.v1');
    assert.deepEqual(
      Object.keys(payload.candidate).sort(),
      ['at', 'detectedCount', 'kind', 'requiredCount', 'strict', 'triggerText'],
    );
    assert.equal(payload.candidate.kind, 'dispatch');
    assert.equal(payload.candidate.triggerText, INCIDENT_TEXT);
    assert.equal(payload.candidate.strict, true);
    assert.equal(payload.candidate.requiredCount, 1);
    assert.equal(payload.candidate.detectedCount, 0);
    assert.equal(typeof payload.candidate.at, 'string');
    assert.equal(Number.isNaN(Date.parse(payload.candidate.at)), false);
    assert.equal(typeof payload.now, 'string');
    assert.equal(Number.isNaN(Date.parse(payload.now)), false);

    // lastTurns: finalized user + assistant lines only (no drafts).
    assert.equal(Array.isArray(payload.lastTurns), true);
    assert.deepEqual(payload.lastTurns.map((line) => line.role), ['user', 'assistant']);
    assert.equal(payload.lastTurns[0].text, '帮我整理一下需求');
    assert.equal(payload.lastTurns[1].text, INCIDENT_TEXT);
    for (const line of payload.lastTurns) {
      assert.deepEqual(Object.keys(line).sort(), ['at', 'role', 'text']);
    }

    // actions: exactly the four documented lists.
    assert.deepEqual(Object.keys(payload.actions).sort(), ['delegationsCreated', 'taskControl', 'tasks', 'toolCalls']);
    const failedControl = payload.actions.taskControl.find((entry) => entry.kind === 'update' && entry.ok === false);
    assert.ok(failedControl, 'failed task-control call is listed with ok:false');
    assert.deepEqual(Object.keys(failedControl).sort(), ['at', 'kind', 'ok', 'taskId']);
    assert.equal(failedControl.taskId, '');
    const failedTool = payload.actions.toolCalls.find((entry) => entry.name === 'concertante_voice_task_update');
    assert.ok(failedTool, 'the failed tool call is listed');
    assert.equal(failedTool.ok, false, 'm3: the control tool ran fine but its output said 未找到任务 -> ok:false');
    assert.deepEqual(Object.keys(failedTool).sort(), ['at', 'name', 'ok']);
    const listedTask = payload.actions.tasks.find((task) => task.taskId === 'vt-watchdog-llm-task-1');
    assert.ok(listedTask, 'recent task from store.list() is listed');
    assert.equal(listedTask.status, 'queued');
    assert.equal(listedTask.title, '测试会话');
    assert.equal(typeof listedTask.updatedAt, 'string');
    assert.deepEqual(Object.keys(listedTask).sort(), ['status', 'taskId', 'title', 'updatedAt']);
    assert.deepEqual(
      payload.actions.tasks.map((task) => task.taskId),
      ['vt-watchdog-llm-task-1'],
      'm5: other-session tasks and vt-tombstone-* tasks are filtered out',
    );
    assert.equal(call.user.includes('别的会话'), false);
    assert.equal(call.user.includes('墓碑任务'), false);
    assert.ok(Array.isArray(payload.actions.delegationsCreated));
    // No diagnostics field was added for the watchdog review.
    const state = await manager.getState();
    assert.equal(state.diagnostics.moss.watchdogReview, undefined);
    assert.equal(state.diagnostics.moss.dispatchPromiseWatchdog, undefined);
  }, { llmReview: { model: 'moss', watchdog: 'on' }, reviewModel: client });
});

test('integration (LLM review): shadow mode calls the model and logs metadata only; the deterministic reminder is unchanged', async () => {
  const factLine = '动作清单显示：只新建了《周报汇总》这一个任务。';
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: false, reasonCode: 'fulfilled' }, 7));
  await withManager(async ({ conn, capture }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_shadow_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(100);
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], DISPATCH_PROMISE_REMINDER_TEXT, 'shadow keeps the rule reminder (no factLine)');
    assert.equal(calls.length, 1);
    const logs = capture.watchdogReviewLogs();
    const meta = logs.find((entry) => entry && entry.outcome === 'shadow');
    assert.ok(meta, 'shadow outcome logged');
    assert.equal(meta.ruleWouldRemind, true);
    assert.equal(meta.remind, false);
    assert.equal(meta.reasonCode, 'fulfilled');
    assert.equal(meta.latencyMs, 7);
    const serialized = JSON.stringify(meta);
    assert.equal(serialized.includes(INCIDENT_TEXT), false, 'no transcript text in the log');
    assert.equal(serialized.includes(API_KEY), false, 'no API key in the log');
    assert.equal(serialized.includes(factLine), false, 'no factLine text in the log');
  }, { llmReview: { model: 'moss', watchdog: 'shadow' }, reviewModel: client });
});

test('integration (LLM review): watchdog=off never calls the review model', async () => {
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: false, reasonCode: 'fulfilled' }));
  await withManager(async ({ conn }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_off_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(80);
    assert.equal(calls.length, 0);
    assert.equal(conn.commentary.filter(isDispatchReminder)[0], DISPATCH_PROMISE_REMINDER_TEXT);
  }, { llmReview: { model: 'moss', watchdog: 'off' }, reviewModel: client });
});

test('integration (LLM review): on mode applies a strict veto (no reminder when the model proves it was fulfilled)', async () => {
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: false, reasonCode: 'fulfilled' }));
  await withManager(async ({ conn }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_on_veto_1');
    await delay(400);
    assert.equal(calls.length, 1);
    assert.equal(conn.commentary.filter(isDispatchReminder).length, 0);
  }, { llmReview: { model: 'moss', watchdog: 'on' }, reviewModel: client });
});

test('integration (LLM review): at most 12 reviews per call; later reminders fall back to the rule path', async () => {
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE }));
  await withManager(async ({ conn }) => {
    for (let i = 0; i < 13; i += 1) {
      const before = conn.commentary.filter(isDispatchReminder).length;
      finalAssistant(conn, `我马上派给后端去查第${i}件。`, `run_cap_${i}`);
      await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === before + 1, { timeoutMs: 3000, intervalMs: 5 });
      await delay(15);
    }
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 13);
    assert.equal(calls.length, 12, 'only 12 model reviews in one call');
    assert.equal(sent[11], `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(sent[12], DISPATCH_PROMISE_REMINDER_TEXT, 'the 13th review falls back to the deterministic text');
  }, { llmReview: { model: 'moss', watchdog: 'on' }, reviewModel: client, dispatchWatchdog: { graceMs: 20, cooldownMs: 5 } });
});

test('integration (LLM review): 3 consecutive failures open the breaker for the rest of the call; reminders fall back to rules', async () => {
  const responses = [
    { ok: false, content: '', latencyMs: 1900, model: 'nex-n2.6', errorCode: 'timeout' },
    { ok: true, content: 'not json at all', latencyMs: 5, model: 'nex-n2.6', errorCode: null },
    { ok: true, content: JSON.stringify({ remind: 'yes', reasonCode: 'fulfilled' }), latencyMs: 5, model: 'nex-n2.6', errorCode: null },
  ];
  let index = 0;
  const { client, calls } = fakeReviewModel(() => responses[Math.min(index++, responses.length - 1)]);
  await withManager(async ({ conn }) => {
    for (let i = 0; i < 5; i += 1) {
      const before = conn.commentary.filter(isDispatchReminder).length;
      finalAssistant(conn, `我马上派给后端去处理第${i}件。`, `run_breaker_${i}`);
      await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === before + 1, { timeoutMs: 3000, intervalMs: 5 });
      await delay(15);
    }
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 5, 'every promise still reminds through the rule path');
    assert.equal(calls.length, 3, 'no model call after 3 consecutive failures');
    for (const text of sent) assert.equal(text, DISPATCH_PROMISE_REMINDER_TEXT);
  }, { llmReview: { model: 'moss', watchdog: 'on' }, reviewModel: client, dispatchWatchdog: { graceMs: 20, cooldownMs: 5 } });
});

test('integration (LLM review): one successful review resets the consecutive-failure counter (breaker does not open across 2 failures + success + 2 failures)', async () => {
  const okResponse = {
    ok: true,
    content: JSON.stringify({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE }),
    latencyMs: 5,
    model: 'nex-n2.6',
    errorCode: null,
  };
  const failResponse = { ok: false, content: '', latencyMs: 5, model: 'nex-n2.6', errorCode: 'timeout' };
  const sequence = [failResponse, failResponse, okResponse, failResponse, failResponse, okResponse];
  let index = 0;
  const { client, calls } = fakeReviewModel(() => sequence[Math.min(index++, sequence.length - 1)]);
  await withManager(async ({ conn }) => {
    for (let i = 0; i < 6; i += 1) {
      const before = conn.commentary.filter(isDispatchReminder).length;
      finalAssistant(conn, `我马上派给后端去处理第${i}件。`, `run_reset_${i}`);
      await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === before + 1, { timeoutMs: 3000, intervalMs: 5 });
      await delay(15);
    }
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(calls.length, 6, 'the success at #3 reset the streak, so #6 was still reviewed');
    assert.equal(sent[0], DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(sent[2], `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(sent[4], DISPATCH_PROMISE_REMINDER_TEXT);
    assert.equal(sent[5], `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
  }, { llmReview: { model: 'moss', watchdog: 'on' }, reviewModel: client, dispatchWatchdog: { graceMs: 20, cooldownMs: 5 } });
});

test('integration (LLM review): changing watchdog from off to on mid-call enables loose-verb screening (updateSettings syncs the switch)', async () => {
  const { client, calls } = fakeReviewModel(() => okVerdict({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE }));
  await withManager(async ({ conn, manager }) => {
    // While watchdog is off, a loose-only sentence must not arm (no review, no reminder).
    finalAssistant(conn, LOOSE_SENTENCE, 'run_mid_1');
    await delay(200);
    assert.equal(calls.length, 0);
    assert.equal(conn.commentary.filter(isDispatchReminder).length, 0);
    // Turn the watchdog on mid-call; updateSettings must sync the loose switch.
    await manager.updateSettings({ llmReview: { model: 'moss', watchdog: 'on' } });
    const looseSentence2 = '好的，我这就设上提醒，记一下周五的会议。';
    finalAssistant(conn, looseSentence2, 'run_mid_2');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(50);
    assert.equal(calls.length, 1);
    assert.equal(conn.commentary.filter(isDispatchReminder).length, 1);
  }, { llmReview: { model: 'moss', watchdog: 'off' }, reviewModel: client });
});

test('integration (LLM review): model=dsh-auxiliary without a bound slot falls back to the rule watchdog without calling a model', async () => {
  await withManager(async ({ conn, capture }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_dsh_aux_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    assert.equal(conn.commentary.filter(isDispatchReminder)[0], DISPATCH_PROMISE_REMINDER_TEXT);
    const meta = capture.watchdogReviewLogs().find((entry) => entry && entry.outcome === 'unavailable');
    assert.ok(meta, 'manager logs an unavailable review');
    assert.equal(meta.reason, 'no-client');
  }, { llmReview: { model: 'dsh-auxiliary', watchdog: 'on' } });
});

test('integration (LLM review): model=dsh-auxiliary with a bound slot but no auxiliaryModel service falls back to the rule watchdog without calling a model', async () => {
  const slotCalls = [];
  const prepareCalls = [];
  const fakeSlot = {
    async resolve(primary, signal) {
      slotCalls.push({ primary, signal });
      return { route: { provider: 'fake-provider', model: 'dsh-fake-review-model' } };
    },
  };
  const fakeLlm = {
    listProviders: () => [{ id: 'fake-provider' }],
    listModels: async () => [],
    async prepareCall(...args) {
      prepareCalls.push(args);
      throw new Error('prepareCall must not be called without the auxiliaryModel service');
    },
  };
  await withManager(async ({ conn, capture }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_dsh_aux_no_service');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], DISPATCH_PROMISE_REMINDER_TEXT);
    const meta = capture.watchdogReviewLogs().find((entry) => entry && entry.outcome === 'unavailable');
    assert.ok(meta, 'manager logs an unavailable review');
    assert.equal(meta.reason, 'no-client');
    assert.equal(slotCalls.length, 0, 'the slot is never resolved without the auxiliaryModel service');
    assert.equal(prepareCalls.length, 0, 'no model call is prepared');
  }, {
    llmReview: { model: 'dsh-auxiliary', watchdog: 'on' },
    auxiliaryReviewSlot: fakeSlot,
    ctx: {
      llm: fakeLlm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) },
      get: () => undefined,
    },
    config: { summarizerCloudConsent: true },
  });
});

test('integration (LLM review): model=dsh-auxiliary with a bound slot uses the DSH auxiliary stream client (consent + primary forwarded)', async () => {
  const slotCalls = [];
  const prepareCalls = [];
  const streamCalls = [];
  const verdict = { remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE };
  const chunkText = JSON.stringify(verdict);
  const configure = (controls) => controls;
  const fakeSlot = {
    async resolve(primary, signal) {
      slotCalls.push({ primary, signal });
      return {
        route: { provider: 'fake-provider', model: 'dsh-fake-review-model' },
        configure,
      };
    },
  };
  const fakeLlm = {
    // Not marked local: the cloud-consent gate must pass via config.summarizerCloudConsent.
    listProviders: () => [{ id: 'fake-provider' }],
    listModels: async () => [],
    async prepareCall(config, signal, passedConfigure) {
      prepareCalls.push({ config, signal, configure: passedConfigure });
      return {
        config: { ...config },
        stream(options) {
          streamCalls.push(options);
          return (async function* () {
            yield { type: 'reasoning-delta', index: 0, text: 'ignored reasoning' };
            yield { type: 'text-delta', index: 1, text: chunkText.slice(0, 10) };
            yield { type: 'text-delta', index: 1, text: chunkText.slice(10) };
            yield { type: 'finish', reason: { kind: 'stop' } };
          })();
        },
      };
    },
  };
  await withManager(async ({ conn }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_dsh_aux_bound_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    const sent = conn.commentary.filter(isDispatchReminder);
    assert.equal(sent.length, 1);
    assert.equal(sent[0], `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
    assert.equal(slotCalls.length, 1, 'dsh-auxiliary went through the slot');
    assert.deepEqual(slotCalls[0].primary, { provider: 'fake-provider', model: 'fake-model' });
    assert.ok(slotCalls[0].signal instanceof AbortSignal);
    assert.equal(prepareCalls.length, 1);
    assert.deepEqual(prepareCalls[0].config, {
      provider: 'fake-provider',
      model: 'dsh-fake-review-model',
      temperature: 0,
      maxTokens: 1536,
    });
    assert.equal(prepareCalls[0].configure, configure);
    assert.ok(prepareCalls[0].signal instanceof AbortSignal);
    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0].system, WATCHDOG_SYSTEM_PROMPT);
    assert.equal(streamCalls[0].messages[0].role, 'user');
    assert.equal(streamCalls[0].messages[0].content[0].type, 'text');
    assert.ok(streamCalls[0].messages[0].content[0].text.includes('"schema":"concertante.watchdog.v1"'));
    assert.ok(streamCalls[0].signal instanceof AbortSignal);
  }, {
    llmReview: { model: 'dsh-auxiliary', watchdog: 'on' },
    auxiliaryReviewSlot: fakeSlot,
    ctx: {
      llm: fakeLlm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) },
      get: (name) => (name === 'auxiliaryModel' ? { service: 'fake-auxiliary-model' } : undefined),
    },
    config: { summarizerCloudConsent: true },
  });
});

test('integration (LLM review): the watchdog review client uses plugin mossLlm baseUrl/model/fetch (and 1536 maxTokens / 6000 ms)', async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'custom-review-model',
        choices: [{
          message: {
            content: JSON.stringify({ remind: true, reasonCode: 'unfulfilled_dispatch', factLine: GOOD_FACT_LINE }),
          },
        }],
      }),
    };
  };
  await withManager(async ({ conn }) => {
    finalAssistant(conn, INCIDENT_TEXT, 'run_cfg_1');
    await waitUntil(() => conn.commentary.filter(isDispatchReminder).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(30);
    assert.equal(requests.length, 1, 'the plugin-configured fetch was used');
    assert.equal(requests[0].url, 'https://custom.moss.example/v1/chat/completions');
    const body = JSON.parse(String(requests[0].init.body));
    assert.equal(body.model, 'custom-review-model');
    assert.equal(body.max_tokens, 1536);
    assert.equal(body.response_format.type, 'json_object');
    assert.equal(conn.commentary.filter(isDispatchReminder)[0], `${DISPATCH_PROMISE_REMINDER_TEXT}（${GOOD_FACT_LINE}）`);
  }, {
    llmReview: { model: 'moss', watchdog: 'on' },
    mossLlm: {
      baseUrl: 'https://custom.moss.example/v1',
      model: 'custom-review-model',
      fetch: fakeFetch,
      timeoutMs: 1234,
    },
  });
});
