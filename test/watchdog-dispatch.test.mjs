// Dispatch-promise watchdog: pure detection + state machine + lightweight
// manager integration (fake connection, real GlobalVoiceManager).
//
// Everything is imported straight from ../src (Node built-in type stripping);
// dist/ is intentionally untouched by this change.
//
//   node --test --test-concurrency=4 test/watchdog-dispatch.test.mjs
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
  DISPATCH_PROMISE_REMINDER_ALTERNATIVES,
  DISPATCH_PROMISE_GRACE_MS,
  DISPATCH_REMINDER_COOLDOWN_MS,
  DISPATCH_RECENT_TASK_WINDOW_MS,
  DISPATCH_DELEGATION_LOOKBACK_MS,
  DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT,
  DISPATCH_PROMISE_MAX_ACTIONS,
  DISPATCH_SUPPLEMENT_REMINDER_TEXT,
  DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES,
  WATCHDOG_LOOSE_VERBS_ENABLED,
  setWatchdogLooseVerbsEnabled,
  WATCHDOG_SUPPLEMENT_ENABLED,
  setWatchdogSupplementEnabled,
  detectDispatchPromise,
  detectDispatchPromiseCount,
} from '../src/watchdog/dispatch-promise.ts';
import { createMockDsh, waitUntil } from './helpers/mock-dsh.mjs';

const { GlobalVoiceManager } = await import('../src/manager.ts');
const { JsonStore } = await import('../src/store.ts');
const { DEFAULT_PROFILE } = await import('../src/types.ts');

const API_KEY = 'sk-test-watchdog-SECRET-123456';
const REMINDER = DISPATCH_PROMISE_REMINDER_TEXT;
const INCIDENT_TEXT = '好，那我把这条交给后端，用 Horizon 去查最近的实训。';

/** Run a test body with the loose-verb screening explicitly on, then restore its default (off). */
function withLooseVerbs(fn) {
  setWatchdogLooseVerbsEnabled(true);
  try {
    return fn();
  } finally {
    setWatchdogLooseVerbsEnabled(false);
  }
}

/* -------------------------------------------------------------------------- */
/* Fake clock + timers (injected into the pure state machine)                 */
/* -------------------------------------------------------------------------- */

function createClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer: (cb, delayMs) => {
      assert.equal(typeof cb, 'function');
      assert.ok(typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0, `bad delay ${delayMs}`);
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
    pending: () => timers.size,
  };
  return clock;
}

function createHarness(overrides = {}) {
  const clock = createClock(0);
  const reminders = [];
  const logs = [];
  const log = (level) => (message, meta) => {
    logs.push({ level, message, meta });
  };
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
  // Explicit `at` timestamps in these tests are wall-clock times. Move the fake
  // clock to that time before the call (firing anything already due, exactly
  // like real time passing) and flush zero-delay wake-ups afterwards (like the
  // event loop running a just-scheduled setTimeout(0)).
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
    noteDelegationCreated(at) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteDelegationCreated(at);
      clock.advanceTo(clock.now());
    },
    noteTaskControlAction(at, kind) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteTaskControlAction(at, kind);
      clock.advanceTo(clock.now());
    },
    noteExistingTask(at, active) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteExistingTask(at, active);
    },
    noteCallAttached(at) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteCallAttached(at);
      clock.advanceTo(clock.now());
    },
    noteCallPaused(at) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteCallPaused(at);
    },
    noteCallDetached(at) {
      if (typeof at === 'number') clock.advanceTo(at);
      raw.noteCallDetached(at);
    },
    reset: () => raw.reset(),
    dispose: () => raw.dispose(),
    snapshot: () => raw.snapshot(),
  };
  return { watchdog, clock, reminders, logs };
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                  */
/* -------------------------------------------------------------------------- */

test('detection: promise patterns with and without punctuation', () => {
  const positives = [
    INCIDENT_TEXT,
    '安排到后端。',
    '让后端去查一下。',
    '派给后端。',
    '交给后台处理。',
    '我这就去派。',
    '马上派。',
    '立刻派。',
    '重新派。',
    '再派一遍。',
    '派一下。',
    '我来派。',
    '给你派。',
    '我把它派出去。',
    '派出去。',
    // no punctuation at all
    '我马上派',
    '好的我马上派给后端',
    '那我现在就派出去',
    '我来派吧',
    // exclamation is not a negation/question
    '好的，我马上派！',
  ];
  for (const text of positives) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `expected promise: ${text}`);
  }
});

test('detection: past-tense claim patterns with and without punctuation', () => {
  const positives = [
    '已经派了。',
    '派好了。',
    '派出去了。',
    '已安排了。',
    '已经安排好了。',
    '已经交给后端了。',
    '已经交给后台了。',
    '交上去了。',
    '已经派好了',
    '已经派给后端了。',
    '已经安排到后端了。',
    '已安排',
    '已经派',
  ];
  for (const text of positives) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'claim' }, `expected claim: ${text}`);
  }
  // The short promise pattern 派出去 must not steal the claim 派出去了.
  assert.deepEqual(detectDispatchPromise('派出去了。'), { kind: 'claim' });
  assert.deepEqual(detectDispatchPromise('派出去。'), { kind: 'promise' });
});

test('detection: past-time markers and completed aspect are claims, not future promises', () => {
  const past = [
    // Past-time markers: a promise-shaped phrase about something that already
    // happened is a claim (claim-mode 120s / non-terminal task window).
    '那条任务派出去很久了。',
    '上次交给后端了。',
    '之前派出去的那个。',
    '昨天安排到后端的。',
    '前天派给后端的。',
    '那时让后端去查了。',
    '刚才我把它派出去。',
    '之前交给后台过。',
    // Completed aspect right after the promise-shaped phrase (0-4 chars then 了/过).
    '派出去很久了。',
    '派出去过。',
    '交给后端了。',
    '交给后台了。',
    '交给后端很久了。',
    '安排到后端了。',
    '安排到后端好几天了。',
    '派给后端了。',
    '派给后端很久了。',
    '让后端去查了。',
    '让后端去过。',
    // Same forms without punctuation.
    '那条任务派出去很久了',
    '上次交给后端了',
    '交给后端了',
    '派给后端了',
  ];
  for (const text of past) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'claim' }, `expected claim (past/completed): ${text}`);
  }
  // Genuine future commitments still classify as promise (no past marker, no
  // completion aspect within the short distance).
  for (const text of ['我马上派出去。', '等下我就交给后端。', '我现在把这条交给后端去查。', '我这就去派给后端。']) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `expected promise: ${text}`);
  }
});

test('detection: past-time marker only downgrades to claim when adjacent to the matched dispatch phrase', () => {
  // Must be CLAIM: marker within 8 code points before the dispatch phrase and
  // no punctuation/newline in between.
  const claims = [
    '刚才派出去的那个。',
    '之前交给后端了。',
    '上次重新派过一次。',
    '刚才我把它派出去。',
    '刚才啊重新派。',
  ];
  for (const text of claims) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'claim' }, `expected claim (adjacent past marker): ${text}`);
  }
  // 8 code points of filler between marker and phrase is still adjacent; 9 is not.
  assert.deepEqual(detectDispatchPromise('刚才一二三四五六七八重新派。'), { kind: 'claim' });
  assert.deepEqual(detectDispatchPromise('刚才一二三四五六七八九重新派。'), { kind: 'promise' });
  // Punctuation or a newline breaks adjacency.
  assert.deepEqual(detectDispatchPromise('刚才，重新派。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('刚才：重新派。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('刚才\n重新派。'), { kind: 'promise' });
  // The two real-incident sentences must stay futures even though they say 刚才.
  assert.deepEqual(
    detectDispatchPromise('刚才那条补不上，我重新派一条查考试时间的，直接写明用 SUSTech CLI 来查。'),
    { kind: 'promise' },
  );
  assert.deepEqual(
    detectDispatchPromise('刚才那两条我一起办：先停掉查新闻，再让它去查最近考试的时间安排。'),
    { kind: 'promise' },
  );
  assert.deepEqual(detectDispatchPromise('之前查过邮箱，现在我重新派一条。'), { kind: 'promise' });
  // Broad commitment words do not use the past-marker adjacency downgrade.
  assert.deepEqual(detectDispatchPromise('刚才那两条我一起办：先停掉查新闻，让它去查。'), { kind: 'promise' });
});

test('detection: broad commitment words only count with backend intent in the same sentence', () => {
  const positives = [
    '这个任务我来办。',
    '这两个任务我一起办。',
    '这条它在后台，马上办。',
    '它在等，我这就办。',
    '这个会话我来处理。',
    '这个会话我这就处理。',
    '把查新闻和查考试一起派。',
    '这些任务我去办。',
    '这些任务这就去办。',
    '这个任务我这就办。',
    '这个任务我马上办，它等着。',
  ];
  for (const text of positives) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `expected broad promise: ${text}`);
  }
  // No backend intent token AND no first-person/future marker before a verb
  // -> not a dispatch promise (original broad-commitment rule).
  const negatives = [
    '这个一起办。',
    '你们处理一下。',
    '你们一起处理。',
    '今天天气不错。',
  ];
  for (const text of negatives) {
    assert.equal(detectDispatchPromise(text), undefined, `must not match without backend intent or a future marker: ${text}`);
  }
  // The verb-driven loose rule (WATCHDOG_LOOSE_VERBS_ENABLED, off by default)
  // deliberately turns these old broad-commitment negatives (first-person
  // marker + action verb) into promises; enable it explicitly and restore the
  // default afterwards. (Checked in detail in the loose-verb test.)
  withLooseVerbs(() => {
    for (const text of [
      '我帮您查一下。',
      '这个我来办。',
      '我这就处理。',
      '马上办！',
      '这些事我去办。',
      '这个我来处理。',
      '我们先一起办吧。',
      '这个马上办。',
    ]) {
      assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `loose verb promise: ${text}`);
    }
  });
  // A question/negation marker still skips the whole sentence.
  assert.equal(detectDispatchPromise('这个任务我来办吗？'), undefined);
  assert.equal(detectDispatchPromise('这个任务先不一起办。'), undefined);
});

test('detection: verb-driven loose screening (first-person/future marker + action verb within 6 code points, or backend-pointing structure + verb), negation and claim routing', () => withLooseVerbs(() => {
  // The real incident sentence: "设上" is in no strict phrase list; 我 / 这就
  // within 2 code points before 设 makes it a loose promise.
  assert.deepEqual(detectDispatchPromise('好，四场考试各提前半小时提醒，我这就设上。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('好，四场考试各提前半小时提醒，我这就设上'), { kind: 'promise' });
  // First-person / future marker + action verb.
  for (const text of [
    '我帮您查一下。',
    '我马上设置。',
    '稍后我整理一下。',
    '接下来写报告。',
    '等下我发给他。',
    '我现在就打开文件。',
    '我来订个会议室。',
    '我给你预约。',
    '我先查一下航班。',
    '我这就去设个提醒。',
    '回头我删除这条。',
    '我这就去办了。',
  ]) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `loose verb promise: ${text}`);
  }
  // Backend-pointing structures: fixed backend tokens + any verb, or 让/叫…去 + verb.
  for (const text of [
    '让后端查一下。',
    '让后台整理一下。',
    '叫他去整理。',
    '让它去查一下。',
    '安排到后端查一下。',
  ]) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'promise' }, `backend structure promise: ${text}`);
  }
  // Marker distance: 6 code points between marker end and verb still hits; 7 does not.
  assert.deepEqual(detectDispatchPromise('我123456查。'), { kind: 'promise' });
  assert.equal(detectDispatchPromise('我1234567查。'), undefined);
  // No marker and no backend structure -> not a loose promise.
  for (const text of ['查一下。', '设置提醒。', '整理一下文件。', '我来念给您听。']) {
    assert.equal(detectDispatchPromise(text), undefined, `no marker / no backend structure: ${text}`);
  }
  // Negation / question markers skip the whole sentence for the new verbs too.
  for (const text of [
    '我不查了。',
    '不用设置。',
    '先别改。',
    '不要马上安排。',
    '没设置提醒。',
    '别删除那个。',
    '不让后端去查。',
    '要不要设个提醒？',
    '我马上查吗？',
    '能不能查一下？',
    '需不需要整理？',
    '是否马上设置？',
  ]) {
    assert.equal(detectDispatchPromise(text), undefined, `negation/question must skip: ${text}`);
  }
  // Past / completed aspect -> CLAIM (120 s / non-terminal task window):
  // 了/过/好/完 within 4 code points after the verb, or 已/已经/刚才
  // immediately before it, unless a future adverb (这就/马上/…) is adjacent.
  for (const text of [
    '我帮您查了一下。',
    '我已经设置了。',
    '我刚才查了。',
    '我设置好了。',
    '我发完了。',
    '让他去查了。',
  ]) {
    assert.deepEqual(detectDispatchPromise(text), { kind: 'claim' }, `loose verb claim: ${text}`);
  }
  // Future adverb adjacent to the verb keeps it a promise despite 了.
  assert.deepEqual(detectDispatchPromise('我这就去办了。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('我马上安排了。'), { kind: 'promise' });
  // Bare 我 before a verb + completion does NOT override claim routing.
  assert.deepEqual(detectDispatchPromise('我帮您查了。'), { kind: 'claim' });
}));

test('detection: promised action count recognizes only explicit task units (numeral + optional quantifier + 任务/件事/事情/工作/活儿/活), caps at 5', () => {
  // Numeral + optional quantifier (个/件/项/份/条) + explicit task unit.
  assert.equal(detectDispatchPromiseCount('两条任务一起交给后端。'), 2);
  assert.equal(detectDispatchPromiseCount('两件事都安排到后端。'), 2);
  assert.equal(detectDispatchPromiseCount('三件事它在等，我一起办。'), 3);
  assert.equal(detectDispatchPromiseCount('两个任务我来办。'), 2);
  assert.equal(detectDispatchPromiseCount('3条任务都派。'), 3);
  assert.equal(detectDispatchPromiseCount('三份工作交给后端。'), 3);
  assert.equal(detectDispatchPromiseCount('两份事情交给后端。'), 2);
  assert.equal(detectDispatchPromiseCount('四条活儿交给后端。'), 4);
  // Above the cap -> 5.
  assert.equal(detectDispatchPromiseCount('6件任务交给后端。'), 5);
  assert.equal(detectDispatchPromiseCount('十件事交给后端。'), 5);
  assert.equal(DISPATCH_PROMISE_MAX_ACTIONS, 5);
  // No recognized count -> 1 (behaviour unchanged).
  assert.equal(detectDispatchPromiseCount('我马上派。'), 1);
  assert.equal(detectDispatchPromiseCount('刚才那条补不上，我重新派一条查考试时间的。'), 1);
  // Loose item counts, steps and coordinated lists are NOT task units -> 1.
  assert.equal(detectDispatchPromiseCount('我马上派给后端处理这两个问题。'), 1);
  assert.equal(detectDispatchPromiseCount('我把结果和日志一起交给后端。'), 1);
  assert.equal(detectDispatchPromiseCount('我把它分成三步交给后端。'), 1);
  assert.equal(detectDispatchPromiseCount('这两条都交给后端。'), 1);
  assert.equal(detectDispatchPromiseCount('查新闻和查考试一起交给后端。'), 1);
  assert.equal(detectDispatchPromiseCount('查新闻、查考试、查作业同时交给后端。'), 1);
  assert.equal(detectDispatchPromiseCount('查新闻并且查考试一并交给后端。'), 1);
});

test('reminder text: count-aware partial reminder names N and count and keeps the client delegation instruction', () => {
  assert.equal(
    DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(2, 1),
    '你承诺了 2 件事，目前只检测到 1 个后台动作；请把剩下的也通过 client delegation 行为拉起。',
  );
  const sample = DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(5, 3);
  assert.ok(sample.includes('5'));
  assert.ok(sample.includes('3'));
  assert.ok(sample.includes('client delegation'));
  assert.notEqual(DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(2, 1), REMINDER);
});

test('detection: negation and question markers suppress the whole sentence', () => {
  const negatives = [
    '我不派。',
    '还没派呢。',
    '未派。',
    '没有派出去。',
    '不用派了。',
    '先不派了。',
    '暂不安排。',
    '要不要派？',
    '是否马上派？',
    '需不需要马上派？',
    '我马上派吗？',
    '能不能马上派？',
    '已经派好了吗？',
    '派好了？',
    '已经交给后端了吗？',
    '没有交给后端。',
    '没安排到后端。',
    '不让后端去查。',
    '不要马上派。',
    '这个就不交给后端了。',
    '已经派好了？',
    '派一下?',
    // No-punctuation question forms for the dispatch verbs.
    '派出去没',
    '派出去没有',
    '交给后端没',
    '交给后端没有',
    '交给后台没',
    '交给后台没有',
    '派给后端没',
    '派给后端没有',
    '派出去没？',
    '交给后端没有？',
    '派给后端没？',
  ];
  for (const text of negatives) {
    assert.equal(detectDispatchPromise(text), undefined, `must not match: ${text}`);
  }
  assert.equal(detectDispatchPromise(''), undefined);
  assert.equal(detectDispatchPromise('   '), undefined);
  assert.equal(detectDispatchPromise('今天天气不错，我们继续聊新闻。'), undefined);
  assert.equal(detectDispatchPromise(null), undefined);
  assert.equal(detectDispatchPromise(undefined), undefined);
});

test('detection: sentence-level semantics, mixed sentences, cross-sentence and no punctuation', () => {
  assert.deepEqual(detectDispatchPromise('好的。我把这条交给后端。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('这件事先不派了。我马上派给后端。'), { kind: 'promise' });
  // Per-sentence rule: the first sentence is a clean promise even though a
  // later sentence retracts it.
  assert.deepEqual(detectDispatchPromise('我马上派。不过先不派了。'), { kind: 'promise' });
  // In one sentence a negation marker skips the whole sentence.
  assert.equal(detectDispatchPromise('我马上派不过先不派了'), undefined);
  assert.equal(detectDispatchPromise('我马上派，但是先不派了。'), undefined);
  // Claim + non-overlapping future promise in one sentence -> promise wins.
  assert.deepEqual(detectDispatchPromise('已经派好了，我马上再派一遍。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('我马上派，不过已经派好了。'), { kind: 'promise' });
  // Claim-only with overlapping promise substring stays a claim.
  assert.deepEqual(detectDispatchPromise('已经交给后端了。'), { kind: 'claim' });
  // Semicolon and newline split sentences too.
  assert.deepEqual(detectDispatchPromise('先不派；我马上派。'), { kind: 'promise' });
  assert.deepEqual(detectDispatchPromise('不派\n我立刻派'), { kind: 'promise' });
  assert.equal(detectDispatchPromise('先不派；暂不安排'), undefined);
  // No punctuation at all: the whole text is one sentence.
  assert.deepEqual(detectDispatchPromise('好的我马上派给后端'), { kind: 'promise' });
  assert.equal(detectDispatchPromise('好的我马上派不过先不派了'), undefined);
});

/* -------------------------------------------------------------------------- */
/* Reminder text                                                              */
/* -------------------------------------------------------------------------- */

test('reminder text: fact first, then the user-approved instruction to create the task through client delegation; alternatives are present', () => {
  assert.equal(
    REMINDER,
    '还没有检测到任何后台任务被创建，如果你在派发任务，请现在显式通过 client delegation 行为拉起后台任务。',
  );
  assert.ok(Array.from(REMINDER).length <= 80, 'within the ~80 code point budget');
  assert.equal(Array.from(REMINDER).filter((ch) => ch === '。').length, 1);
  // The fact must come first and the mechanism must be named for the model.
  assert.ok(REMINDER.startsWith('还没有检测到任何后台任务被创建'));
  assert.ok(REMINDER.includes('client delegation'));
  assert.ok(Array.isArray(DISPATCH_PROMISE_REMINDER_ALTERNATIVES));
  assert.ok(DISPATCH_PROMISE_REMINDER_ALTERNATIVES.length >= 1 && DISPATCH_PROMISE_REMINDER_ALTERNATIVES.length <= 2);
  for (const alternative of DISPATCH_PROMISE_REMINDER_ALTERNATIVES) {
    assert.notEqual(alternative, REMINDER);
    assert.ok(Array.from(alternative).length <= 60);
  }
  // Contracted defaults.
  assert.equal(DISPATCH_PROMISE_GRACE_MS, 10_000);
  assert.equal(DISPATCH_REMINDER_COOLDOWN_MS, 30_000);
  assert.equal(DISPATCH_RECENT_TASK_WINDOW_MS, 120_000);
  assert.equal(DISPATCH_DELEGATION_LOOKBACK_MS, 15_000);
});

/* -------------------------------------------------------------------------- */
/* State machine                                                              */
/* -------------------------------------------------------------------------- */

test('state machine: promise with no delegation fires exactly once after 10s', () => {
  const { watchdog, clock, reminders } = createHarness();
  assert.deepEqual(watchdog.noteAssistantFinal(INCIDENT_TEXT, 1_000), { kind: 'promise', armed: true, reason: 'armed' });
  assert.equal(watchdog.snapshot().armed.deadlineAt, 11_000);
  clock.advanceTo(10_999);
  assert.equal(reminders.length, 0, 'not before the 10 s deadline');
  clock.advanceTo(11_000);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, REMINDER);
  assert.equal(reminders[0].kind, 'promise');
  assert.equal(reminders[0].promiseAt, 1_000);
  assert.equal(reminders[0].deadlineAt, 11_000);
  assert.equal(reminders[0].triggeredAt, 11_000);
  assert.equal(reminders[0].triggerReason, 'deadline');
  assert.equal(reminders[0].reminderIndex, 1);
  assert.equal(reminders[0].graceMs, 10_000);
  assert.equal(reminders[0].cooldownMs, 30_000);
  // Never repeated for the same promise.
  clock.advanceTo(600_000);
  assert.equal(reminders.length, 1);
  assert.equal(watchdog.snapshot().armed.status, 'reminded');
  assert.equal(watchdog.snapshot().timerScheduled, false);
  // Repeating the same sentence does not arm again.
  assert.deepEqual(watchdog.noteAssistantFinal(INCIDENT_TEXT, 700_000), { kind: 'promise', armed: false, reason: 'duplicate-sentence' });
  clock.advanceTo(1_000_000);
  assert.equal(reminders.length, 1);
});

test('state machine: a delegation created after the promise resolves it (no reminder)', () => {
  const { watchdog, clock, reminders, logs } = createHarness();
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  watchdog.noteDelegationCreated(4_000);
  assert.equal(watchdog.snapshot().armed.status, 'resolved');
  assert.equal(watchdog.snapshot().timerScheduled, false);
  clock.advanceTo(100_000);
  assert.equal(reminders.length, 0);
  const resolved = logs.find((entry) => entry.meta && entry.meta.resolvedReason === 'delegation-created');
  assert.ok(resolved, 'logs the resolve reason (metadata only)');
  assert.equal(resolved.meta.resolved, true);
  assert.equal(resolved.meta.promiseAt, 1_000);
  assert.equal('sentence' in resolved.meta, false);
  assert.equal('text' in resolved.meta, false);
});

test('state machine: delegation created up to 15s before the sentence resolves it; 15s is not a 120s promise window', () => {
  // Just before the sentence (promise kind): treated as already dispatched.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    watchdog.noteDelegationCreated(5_000);
    assert.deepEqual(watchdog.noteAssistantFinal('我马上派。', 20_000), { kind: 'promise', armed: false, reason: 'delegation-just-before' });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
    const resolved = logs.find((entry) => entry.meta && entry.meta.resolvedReason === 'delegation-just-before');
    assert.ok(resolved);
    assert.equal(resolved.meta.resolved, true);
    assert.equal(resolved.meta.lookbackMs, 15_000);
  }
  // Claim kind, just before.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(5_000);
    assert.deepEqual(watchdog.noteAssistantFinal('已经派好了。', 20_000), { kind: 'claim', armed: false, reason: 'delegation-just-before' });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A delegation 15.001s earlier does NOT silence a new PROMISE (only 15s look-back).
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(5_000);
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 20_001).armed, true);
    clock.advanceTo(30_001);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 30_001);
  }
  // A delegation 20s earlier DOES silence a CLAIM (120s claim window).
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(5_000);
    assert.deepEqual(watchdog.noteAssistantFinal('已经派好了。', 25_000), { kind: 'claim', armed: false, reason: 'existing-task' });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A delegation older than 120s no longer silences a CLAIM.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(5_000);
    assert.equal(watchdog.noteAssistantFinal('已经派好了。', 126_001).armed, true);
    clock.advanceTo(136_001);
    assert.equal(reminders.length, 1);
  }
});

test('state machine: a newly armed pending promise is superseded by a new promise sentence', () => {
  const { watchdog, clock, reminders } = createHarness();
  watchdog.noteAssistantFinal('我马上派。', 1_000); // deadline 11000
  assert.equal(watchdog.noteAssistantFinal('好，我这就去派。', 4_000).armed, true); // replaces, deadline 14000
  assert.equal(watchdog.snapshot().armed.deadlineAt, 14_000);
  clock.advanceTo(13_999);
  assert.equal(reminders.length, 0);
  clock.advanceTo(14_000);
  assert.equal(reminders.length, 1, 'the superseded promise does not fire separately');
  assert.equal(reminders[0].promiseAt, 4_000);
});

test('state machine: tool calls after the promise only extend the deadline (max(deadline, callAt+10s)); before-promise calls never suppress', () => {
  // Promise -> call at 4000 extends to 14000.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000); // deadline 11000
    watchdog.noteToolCall(4_000, 'call-a'); // deadline max(11000, 14000)
    assert.equal(watchdog.snapshot().armed.deadlineAt, 14_000);
    watchdog.noteToolSettled(4_500, 'call-a');
    clock.advanceTo(13_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(14_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 14_000);
    assert.equal(reminders[0].triggerReason, 'deadline');
  }
  // Chained calls extend again: 4000 -> 14000, then 9000 -> 19000.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000);
    watchdog.noteToolCall(4_000, 'call-a');
    watchdog.noteToolSettled(4_500, 'call-a');
    watchdog.noteToolCall(9_000, 'call-b');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 19_000);
    watchdog.noteToolSettled(9_500, 'call-b');
    clock.advanceTo(18_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(19_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 19_000);
  }
  // A tool call BEFORE the promise neither suppresses nor pushes the deadline.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteToolCall(500, 'call-query');
    watchdog.noteToolSettled(700, 'call-query');
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 2_000).armed, true);
    assert.equal(watchdog.snapshot().armed.deadlineAt, 12_000);
    clock.advanceTo(11_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 12_000);
  }
});

test('state machine: no trigger while a foreground tool call is in flight; settlement re-evaluates a due promise', () => {
  // In-flight tracked via the callId.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000); // deadline 11000
    watchdog.noteToolCall(2_000, 'call-long'); // in flight, deadline max(11000, 12000)=12000
    clock.advanceTo(11_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(12_000); // timer fires while still in flight -> blocked, not reminded
    assert.equal(reminders.length, 0);
    assert.equal(watchdog.snapshot().armed.status, 'armed');
    clock.advanceTo(30_000);
    assert.equal(reminders.length, 0, 'still in flight at 30s');
    watchdog.noteToolSettled(30_000, 'call-long'); // re-evaluates immediately (deadline passed)
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 30_000);
    assert.equal(reminders[0].triggerReason, 'tool-in-flight-cleared');
    clock.advanceTo(60_000);
    assert.equal(reminders.length, 1);
  }
  // In-flight tracked only by the external probe (e.g. pendingToolCalls.size > 0).
  {
    let busy = false;
    const { watchdog, clock, reminders } = createHarness({ hasInFlightTools: () => busy });
    watchdog.noteAssistantFinal('我马上派。', 1_000); // deadline 11000
    busy = true;
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 0, 'blocked by the external in-flight probe');
    clock.advanceTo(20_000);
    assert.equal(reminders.length, 0);
    busy = false;
    watchdog.noteToolSettled(25_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 25_000);
  }
  // Settlement BEFORE the deadline reschedules for the deadline, not earlier.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000); // deadline 11000
    watchdog.noteToolCall(2_000, 'call-short'); // deadline 12000
    watchdog.noteToolSettled(3_000, 'call-short');
    clock.advanceTo(11_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
  }
});

test('state machine: triggerReason is deadline when a timer merely fires late; only a real in-flight wait marks tool-in-flight-cleared', () => {
  let now = 1_000;
  let fire = null;
  const reminders = [];
  const watchdog = new DispatchPromiseWatchdog({
    now: () => now,
    setTimer: (cb) => {
      fire = cb;
      return 1;
    },
    clearTimer: () => {
      fire = null;
    },
    deliver: (text, info) => {
      reminders.push(info);
      return true;
    },
  });
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  assert.equal(typeof fire, 'function');
  // Simulate timer jitter: the callback runs 500 ms after the 11000 deadline
  // although no tool call was ever in flight.
  now = 11_500;
  fire();
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].triggeredAt, 11_500);
  assert.equal(reminders[0].triggerReason, 'deadline', 'late timer without an in-flight wait stays deadline');
});

test('state machine: cooldown is a 30s minimum spacing (deferred, not dropped); new sentences re-arm', () => {
  const { watchdog, clock, reminders } = createHarness();
  watchdog.noteAssistantFinal('我马上派。', 0);
  clock.advanceTo(10_000);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].triggeredAt, 10_000);
  // New promise at 12000 -> deadline 22000, but cooldown runs until 40000.
  assert.equal(watchdog.noteAssistantFinal('好，我这就去派。', 12_000).armed, true);
  assert.equal(watchdog.snapshot().armed.deadlineAt, 22_000);
  clock.advanceTo(22_000);
  assert.equal(reminders.length, 1, 'within cooldown: deferred');
  clock.advanceTo(39_999);
  assert.equal(reminders.length, 1);
  clock.advanceTo(40_000);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].triggeredAt, 40_000);
  assert.equal(reminders[1].triggerReason, 'cooldown-elapsed');
  assert.equal(reminders[1].reminderIndex, 2);
  assert.equal(reminders[1].promiseAt, 12_000);
  assert.equal(reminders[1].deadlineAt, 22_000);
  assert.ok(reminders[1].triggeredAt - reminders[0].triggeredAt >= 30_000);
  // Third promise at 41000 -> deadline 51000, cooldown until 70000.
  assert.equal(watchdog.noteAssistantFinal('交给我来派。', 41_000).armed, true);
  clock.advanceTo(51_000);
  assert.equal(reminders.length, 2);
  clock.advanceTo(69_999);
  assert.equal(reminders.length, 2);
  clock.advanceTo(70_000);
  assert.equal(reminders.length, 3);
  assert.equal(reminders[2].triggeredAt, 70_000);
  assert.ok(reminders[2].triggeredAt - reminders[1].triggeredAt >= 30_000);
});

test('state machine: no per-call cap — six distinct promises in one call each remind once', () => {
  const { watchdog, clock, reminders } = createHarness();
  for (let index = 1; index <= 6; index += 1) {
    const at = (index - 1) * 40_000;
    const text = `第${index}条：好，那我把这条交给后端去查。`;
    const decision = watchdog.noteAssistantFinal(text, at);
    assert.equal(decision?.armed, true, `promise #${index} armed`);
    clock.advanceTo(at + 10_000);
    assert.equal(reminders.length, index, `reminder #${index} fired`);
    assert.equal(reminders[index - 1].triggeredAt, at + 10_000);
    assert.equal(reminders[index - 1].reminderIndex, index);
    assert.equal(reminders[index - 1].kind, 'promise');
    // No duplicate while waiting for the next sentence.
    clock.advanceTo(at + 39_999);
    assert.equal(reminders.length, index);
  }
  assert.equal(reminders.length, 6);
  assert.equal(watchdog.snapshot().reminderCount, 6);
  clock.advanceTo(1_000_000);
  assert.equal(reminders.length, 6, 'each promise is reminded at most once; there is no total cap, only 6 promises');
});

test('state machine: claim mode is suppressed by recent task / current non-terminal task; promise mode is not', () => {
  // Recent terminal task (within 120s) suppresses a claim.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, false);
    assert.deepEqual(watchdog.noteAssistantFinal('已经派好了。', 20_000), { kind: 'claim', armed: false, reason: 'existing-task' });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Task created exactly 120s before the claim is still recent enough.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, false);
    assert.equal(watchdog.noteAssistantFinal('已经派好了。', 121_000).armed, false);
    clock.advanceTo(200_000);
    assert.equal(reminders.length, 0);
  }
  // Old but still non-terminal task suppresses a claim regardless of age.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, true);
    assert.deepEqual(watchdog.noteAssistantFinal('已经派好了。', 500_000), { kind: 'claim', armed: false, reason: 'existing-task' });
    clock.advanceTo(600_000);
    assert.equal(reminders.length, 0);
  }
  // Old terminal task: neither recent nor non-terminal -> claim arms and fires.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, false);
    assert.equal(watchdog.noteAssistantFinal('已经派好了。', 125_001).armed, true);
    clock.advanceTo(135_001);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].kind, 'claim');
    assert.equal(reminders[0].triggeredAt, 135_001);
  }
  // Promise mode ignores the 120s task window: a recent task does not silence "我马上派".
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, true);
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 2_000).armed, true);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].kind, 'promise');
  }
  // A task that became terminal is updated by the manager's task-updated feed.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, true);
    assert.equal(watchdog.noteAssistantFinal('已经派好了。', 20_000).armed, false);
    watchdog.noteExistingTask(1_000, false); // task updated to a terminal status
    assert.equal(watchdog.noteAssistantFinal('现在已经派好了。', 130_001).armed, true);
    clock.advanceTo(140_001);
    assert.equal(reminders.length, 1);
  }
});

test('state machine: past-tense / completed forms use claim mode — suppressed by task evidence, still remind when there is none', () => {
  // No task evidence at all: a past-tense claim still reminds (as a claim).
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.deepEqual(watchdog.noteAssistantFinal('那条任务派出去很久了。', 1_000), { kind: 'claim', armed: true, reason: 'armed' });
    clock.advanceTo(10_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].kind, 'claim');
    assert.equal(reminders[0].triggeredAt, 11_000);
  }
  // Recent task evidence suppresses the completed-aspect form in claim mode.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, true);
    assert.deepEqual(watchdog.noteAssistantFinal('上次交给后端了。', 2_000), { kind: 'claim', armed: false, reason: 'existing-task' });
    clock.advanceTo(50_000);
    assert.equal(reminders.length, 0);
  }
  // A recent delegation (within 120s) suppresses the past-marker form too.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(1_000);
    assert.deepEqual(watchdog.noteAssistantFinal('昨天派出去的那个。', 20_000), { kind: 'claim', armed: false, reason: 'existing-task' });
    clock.advanceTo(50_000);
    assert.equal(reminders.length, 0);
  }
  // Future promise wording is still a promise and ignores the claim window.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(1_000, true);
    assert.equal(watchdog.noteAssistantFinal('我马上派出去。', 2_000).armed, true);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].kind, 'promise');
  }
});

test('state machine: multi-action promise requires N actions (cancel + delegation = 2 resolves; one action gives the counted reminder)', () => {
  // cancel (task-control tool call) + delegation = 2 actions -> resolved, no reminder.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    assert.deepEqual(watchdog.noteAssistantFinal('两条任务都交给后端。', 1_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.broad, false);
    assert.equal(watchdog.snapshot().armed.requiredActions, 2);
    watchdog.noteToolCall(2_000, 'call-cancel-1');
    watchdog.noteTaskControlAction(2_000, 'cancel');
    assert.equal(watchdog.snapshot().armed.status, 'armed', 'one of two actions is not enough');
    watchdog.noteToolSettled(2_500, 'call-cancel-1');
    watchdog.noteDelegationCreated(4_000);
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 12_000);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
    const resolved = logs.find((entry) => entry.meta && entry.meta.resolvedReason === 'delegation-created');
    assert.ok(resolved, 'reaching N with a delegation resolves as delegation-created');
  }
  // Only the cancel arrives (explicit promise, N=2): counted reminder at the deadline, once.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('两条任务都交给后端。', 1_000).armed, true); // deadline 11000
    watchdog.noteToolCall(2_000, 'call-cancel-1'); // extends deadline to 12000
    watchdog.noteTaskControlAction(2_000, 'cancel');
    watchdog.noteToolSettled(2_500, 'call-cancel-1');
    clock.advanceTo(11_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(2, 1));
    assert.equal(reminders[0].text, '你承诺了 2 件事，目前只检测到 1 个后台动作；请把剩下的也通过 client delegation 行为拉起。');
    assert.notEqual(reminders[0].text, REMINDER);
    assert.equal(reminders[0].requiredActions, 2);
    assert.equal(reminders[0].detectedActions, 1);
    clock.advanceTo(600_000);
    assert.equal(reminders.length, 1, 'reminded once only');
  }
  // Two task-control actions (cancel + update) also reach N=2 and resolve.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('两条任务都交给后端。', 1_000).armed, true);
    watchdog.noteToolCall(2_000, 'call-a');
    watchdog.noteTaskControlAction(2_000, 'cancel');
    watchdog.noteToolSettled(2_500, 'call-a');
    watchdog.noteToolCall(3_000, 'call-b');
    watchdog.noteTaskControlAction(3_000, 'update');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
});

test('state machine: broad commitment words do not arm after a tool call earlier in the turn, and any later foreground call resolves them as tool-activity', () => {
  // Broad commitment with a foreground tool call already seen in this turn
  // (a function_call frame can arrive before output.transcript.done): not armed.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    watchdog.noteToolCall(500, 'call-cancel-before');
    watchdog.noteTaskControlAction(500, 'cancel');
    watchdog.noteToolSettled(600, 'call-cancel-before');
    const incident = '刚才那两条我一起办：先停掉查新闻，再让它去查最近考试的时间安排。';
    assert.deepEqual(watchdog.noteAssistantFinal(incident, 1_000), {
      kind: 'promise',
      armed: false,
      reason: 'tool-activity-in-turn',
    });
    assert.equal(watchdog.snapshot().armed, null);
    const resolved = logs.find((entry) => entry.meta && entry.meta.resolvedReason === 'tool-activity');
    assert.ok(resolved, 'the ignored broad commitment is logged with the existing tool-activity reason');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A broad commitment with an earlier tool call in the turn also resolves a
  // pending promise with the existing `tool-activity` reason.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 100).armed, true);
    watchdog.noteToolCall(500, 'call-query');
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办。', 1_000), {
      kind: 'promise',
      armed: false,
      reason: 'tool-activity-in-turn',
    });
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    assert.ok(logs.some((entry) => entry.meta && entry.meta.resolvedReason === 'tool-activity'));
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Broad commitment AFTER arming: any foreground tool call resolves it as
  // tool-activity — even when the call's timestamp precedes the sentence.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办。', 1_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.broad, true);
    watchdog.noteToolCall(2_000, 'call-direct-1');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    assert.equal(watchdog.snapshot().timerScheduled, false);
    const resolved = logs.find((entry) => entry.meta && entry.meta.resolvedReason === 'tool-activity');
    assert.ok(resolved, 'broad commitment resolves with reason tool-activity');
    assert.equal(resolved.meta.resolved, true);
    assert.equal('sentence' in resolved.meta, false);
    clock.advanceTo(600_000);
    assert.equal(reminders.length, 0);
  }
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办。', 1_000), { kind: 'promise', armed: true, reason: 'armed' });
    // Arrives after arming but carries an earlier timestamp (out-of-order frame).
    watchdog.noteToolCall(500, 'call-out-of-order');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    assert.ok(logs.some((entry) => entry.meta && entry.meta.resolvedReason === 'tool-activity'));
    clock.advanceTo(600_000);
    assert.equal(reminders.length, 0);
  }
  // Explicit dispatch promise keeps the old behaviour: a tool call after it
  // only extends the deadline (never resolves as tool-activity), and an
  // earlier call in the turn never suppresses it.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteToolCall(500, 'call-before');
    watchdog.noteToolSettled(600, 'call-before');
    watchdog.noteAssistantFinal('我马上派给后端。', 1_000);
    watchdog.noteToolCall(2_000, 'call-query');
    watchdog.noteToolSettled(2_500, 'call-query');
    assert.equal(watchdog.snapshot().armed.status, 'armed');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 12_000);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, REMINDER);
  }
});

test('state machine: loose verb promise (real incident) arms with broad=true, fires once after 10s, and is resolved by any foreground tool call / delegation / successful task control', () => withLooseVerbs(() => {
  // Real incident: "好，四场考试各提前半小时提醒，我这就设上。" with no tool call -> reminder at +10s.
  {
    const { watchdog, clock, reminders } = createHarness();
    const incident = '好，四场考试各提前半小时提醒，我这就设上。';
    assert.deepEqual(watchdog.noteAssistantFinal(incident, 1_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.broad, true);
    assert.equal(watchdog.snapshot().armed.deadlineAt, 11_000);
    clock.advanceTo(10_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, REMINDER);
    assert.equal(reminders[0].kind, 'promise');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 1, 'one promise reminds at most once');
  }
  // "我帮您查一下": a direct/foreground tool call AFTER it resolves the loose promise (no reminder).
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我帮您查一下。', 1_000).armed, true);
    assert.equal(watchdog.snapshot().armed.broad, true);
    watchdog.noteToolCall(2_000, 'call-direct-1');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    watchdog.noteToolSettled(2_500, 'call-direct-1');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Tool call BEFORE the sentence in the same turn: loose hit is not armed.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteToolCall(500, 'call-direct-before');
    watchdog.noteToolSettled(600, 'call-direct-before');
    assert.deepEqual(watchdog.noteAssistantFinal('我帮您查一下。', 1_000), {
      kind: 'promise',
      armed: false,
      reason: 'tool-activity-in-turn',
    });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Out-of-order foreground call (earlier timestamp, arrives after arming) resolves it too.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我帮您查一下。', 1_000).armed, true);
    watchdog.noteToolCall(500, 'call-out-of-order');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A delegation created after the loose promise resolves it.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('好，四场考试各提前半小时提醒，我这就设上。', 1_000).armed, true);
    watchdog.noteDelegationCreated(2_000);
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A successful update/cancel resolves it immediately (no item count).
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我帮您查一下。', 1_000).armed, true);
    watchdog.noteTaskControlAction(2_000, 'update');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Strict dispatch phrases keep the old behaviour: broad=false and a later tool call only extends the deadline.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我马上派给后端。', 1_000).armed, true);
    assert.equal(watchdog.snapshot().armed.broad, false);
    watchdog.noteToolCall(2_000, 'call-query');
    watchdog.noteToolSettled(2_500, 'call-query');
    assert.equal(watchdog.snapshot().armed.status, 'armed');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 12_000);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
  }
}));

test('state machine: loose verb claim routes through the 120s / non-terminal task window (suppressed by active task, reminds when no evidence)', () => withLooseVerbs(() => {
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.deepEqual(watchdog.noteAssistantFinal('我已经设置了。', 50_000), {
      kind: 'claim',
      armed: false,
      reason: 'existing-task',
    });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  {
    const { watchdog, clock, reminders } = createHarness();
    // Terminal task created 200 s before the sentence -> outside the 120 s window.
    watchdog.noteExistingTask(0, false);
    assert.equal(watchdog.noteAssistantFinal('我已经设置了。', 200_000).armed, true);
    assert.equal(watchdog.snapshot().armed.kind, 'claim');
    assert.equal(watchdog.snapshot().armed.broad, true);
    clock.advanceTo(210_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, REMINDER);
  }
}));

test('state machine: WATCHDOG_LOOSE_VERBS_ENABLED defaults to off; enabling restores loose hits and disabling returns to the previous behaviour', () => {
  assert.equal(WATCHDOG_LOOSE_VERBS_ENABLED, false);
  assert.equal(detectDispatchPromise('好，四场考试各提前半小时提醒，我这就设上。'), undefined);
  assert.equal(detectDispatchPromise('我帮您查一下。'), undefined);
  assert.equal(detectDispatchPromise('让它去查一下。'), undefined);
  // Old strict phrases, item counts and claim routing still work with the switch off.
  assert.deepEqual(detectDispatchPromise(INCIDENT_TEXT), { kind: 'promise' });
  assert.equal(detectDispatchPromiseCount('两条任务一起交给后端。'), 2);
  assert.deepEqual(detectDispatchPromise('已经派好了。'), { kind: 'claim' });
  setWatchdogLooseVerbsEnabled(true);
  try {
    assert.equal(WATCHDOG_LOOSE_VERBS_ENABLED, true);
    assert.deepEqual(detectDispatchPromise('好，四场考试各提前半小时提醒，我这就设上。'), { kind: 'promise' });
    assert.deepEqual(detectDispatchPromise('我帮您查一下。'), { kind: 'promise' });
    assert.deepEqual(detectDispatchPromise('让它去查一下。'), { kind: 'promise' });
  } finally {
    setWatchdogLooseVerbsEnabled(false);
  }
  assert.equal(WATCHDOG_LOOSE_VERBS_ENABLED, false);
  assert.equal(detectDispatchPromise('我帮您查一下。'), undefined);
});

test('reminder text: user-supplement reminder is fact first, names concertante_voice_task_update / concertante_voice_tasks, and has an alternative', () => {
  assert.equal(
    DISPATCH_SUPPLEMENT_REMINDER_TEXT,
    '还没有检测到补充说明被送到后台任务；如果用户是在补充或调整要求，请现在调用 concertante_voice_task_update（taskId 不确定先查 concertante_voice_tasks）。',
  );
  assert.ok(Array.from(DISPATCH_SUPPLEMENT_REMINDER_TEXT).length <= 120);
  assert.ok(DISPATCH_SUPPLEMENT_REMINDER_TEXT.startsWith('还没有检测到补充说明被送到后台任务'));
  assert.ok(DISPATCH_SUPPLEMENT_REMINDER_TEXT.includes('concertante_voice_task_update'));
  assert.ok(DISPATCH_SUPPLEMENT_REMINDER_TEXT.includes('concertante_voice_tasks'));
  assert.ok(Array.isArray(DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES));
  assert.ok(DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES.length >= 1);
  for (const alternative of DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES) {
    assert.notEqual(alternative, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
    assert.ok(alternative.includes('concertante_voice_task_update'));
  }
});

test('state machine: user-supplement dimension arms only with active-task evidence and an action/supplement cue; reminds once after 10s', () => {
  // Active task (non-terminal noteExistingTask) + "让他顺便关注一下航班" -> armed supplement, fires at +10s.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.deepEqual(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000), {
      kind: 'supplement',
      armed: true,
      reason: 'armed',
    });
    assert.equal(watchdog.snapshot().armed.kind, 'supplement');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 11_000);
    clock.advanceTo(10_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
    assert.equal(reminders[0].kind, 'supplement');
    assert.equal(reminders[0].triggeredAt, 11_000);
    assert.equal(reminders[0].triggerReason, 'deadline');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 1, 'one supplement promise reminds at most once');
  }
  // Active-task evidence via a delegation created within the 15 s look-back.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(1_000);
    assert.equal(watchdog.noteUserFinal('另外再帮我关注一下航班', 5_000).armed, true);
    clock.advanceTo(15_000);
    assert.equal(reminders.length, 1);
  }
  // A delegation older than the 15 s look-back with no non-terminal task -> no active task.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteDelegationCreated(1_000);
    assert.deepEqual(watchdog.noteUserFinal('让他顺便关注一下航班', 50_000), {
      kind: 'supplement',
      armed: false,
      reason: 'no-active-task',
    });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // No active task at all -> never armed.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.deepEqual(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000), {
      kind: 'supplement',
      armed: false,
      reason: 'no-active-task',
    });
    assert.equal(watchdog.snapshot().armed, null);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // A terminal task is not active-task evidence.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, false);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, false);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // No action verb and no supplement cue -> undefined (e.g. "今天天气不错").
  {
    const { watchdog } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('今天天气不错。', 1_000), undefined);
    assert.equal(watchdog.noteUserFinal('', 1_000), undefined);
  }
});

test('state machine: user-supplement cues and user negations/questions', () => {
  const armedCases = [
    '让他顺便关注一下航班', // verb 让 + cue 顺便/关注
    '补充一下，查一下航班', // 补充 + verb 查
    '改成明天出发', // 改成
    '记得提醒我', // 记得
    '再查一下航班', // 再 + 动词
    '别查航班了', // 别…了 adjustment cue
    '不要再设那个提醒了', // 不要…了 adjustment cue
    '还有航班的信息也关注下', // 还有 + 关注
    '查他的航班', // 动词 + 他
    '我已经查过了', // user sentence is NOT subject to assistant past/claim logic -> still arms
  ];
  for (const text of armedCases) {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    const decision = watchdog.noteUserFinal(text, 1_000);
    assert.ok(decision && decision.armed === true, `expected supplement armed: ${text} (${JSON.stringify(decision)})`);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1, `expected reminder: ${text}`);
    assert.equal(reminders[0].text, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
  }
  const skippedCases = [
    '不用补了',
    '先别改',
    '不用设置了',
    '要不要补充一下？',
    '需不需要调整一下？',
    '能帮我查一下吗？',
    '今天天气不错',
  ];
  for (const text of skippedCases) {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal(text, 1_000), undefined, `expected skipped: ${text}`);
    assert.equal(watchdog.snapshot().armed, null);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
});

test('state machine: supplement resolves only on a successful task update/cancel or a new delegation; a read-only tasks query / direct tool call never resolves (and never extends)', () => {
  // Successful update resolves.
  {
    const { watchdog, clock, reminders, logs } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
    watchdog.noteToolCall(2_000, 'call-update');
    watchdog.noteTaskControlAction(2_000, 'update');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    watchdog.noteToolSettled(2_500, 'call-update');
    assert.ok(logs.some((entry) => entry.meta && entry.meta.resolvedReason === 'task-control-action'));
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Successful cancel resolves.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
    watchdog.noteToolCall(2_000, 'call-cancel');
    watchdog.noteTaskControlAction(2_000, 'cancel');
    watchdog.noteToolSettled(2_500, 'call-cancel');
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // New delegation resolves.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
    watchdog.noteDelegationCreated(3_000);
    assert.equal(watchdog.snapshot().armed.status, 'resolved');
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
  // Only a tasks-list query (foreground tool call) or a direct tool call: still reminds at the original deadline.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
    watchdog.noteToolCall(2_000, 'call-tasks-list');
    watchdog.noteToolSettled(2_500, 'call-tasks-list');
    assert.equal(watchdog.snapshot().armed.status, 'armed');
    assert.equal(watchdog.snapshot().armed.deadlineAt, 11_000, 'a tasks query does not extend the supplement deadline');
    clock.advanceTo(10_999);
    assert.equal(reminders.length, 0);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
  }
  // In-flight tool at the deadline: no trigger; settlement re-evaluates and fires once.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
    watchdog.noteToolCall(9_000, 'call-tasks-list-in-flight');
    clock.advanceTo(30_000);
    assert.equal(reminders.length, 0, 'never triggers while a foreground tool call is in flight');
    watchdog.noteToolSettled(30_000, 'call-tasks-list-in-flight');
    clock.advanceTo(30_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 30_000);
    assert.equal(reminders[0].triggerReason, 'tool-in-flight-cleared');
  }
  // A task-control action BEFORE the user sentence does not resolve the supplement.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteTaskControlAction(1_000, 'update');
    watchdog.noteDelegationCreated(1_000);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 2_000).armed, true);
    clock.advanceTo(12_000);
    assert.equal(reminders.length, 1);
  }
});

test('state machine: supplement shares the cooldown and reminder-once semantics with dispatch promises', () => {
  const { watchdog, clock, reminders } = createHarness();
  watchdog.noteExistingTask(0, true);
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  clock.advanceTo(11_000);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, REMINDER);
  // New supplement 12 s later: due at 22 s but cooldown until 41 s -> deferred, not dropped.
  assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 12_000).armed, true);
  clock.advanceTo(22_000);
  assert.equal(reminders.length, 1, 'within 30s of the previous reminder: deferred');
  clock.advanceTo(40_999);
  assert.equal(reminders.length, 1);
  clock.advanceTo(41_000);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].text, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
  assert.equal(reminders[1].triggerReason, 'cooldown-elapsed');
  assert.equal(reminders[1].reminderIndex, 2);
});

test('state machine: WATCHDOG_SUPPLEMENT_ENABLED=false makes noteUserFinal inert', () => {
  assert.equal(WATCHDOG_SUPPLEMENT_ENABLED, true);
  setWatchdogSupplementEnabled(false);
  try {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteExistingTask(0, true);
    assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000), undefined);
    assert.equal(watchdog.snapshot().armed, null);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
    // Assistant captions are unaffected by the supplement switch.
    assert.equal(watchdog.noteAssistantFinal(INCIDENT_TEXT, 100_000).armed, true);
  } finally {
    setWatchdogSupplementEnabled(true);
  }
  const { watchdog, clock, reminders } = createHarness();
  watchdog.noteExistingTask(0, true);
  assert.equal(watchdog.noteUserFinal('让他顺便关注一下航班', 1_000).armed, true);
  clock.advanceTo(11_000);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, DISPATCH_SUPPLEMENT_REMINDER_TEXT);
});

test('state machine: seen-sentence key includes kind/broad/requiredActions so a same-normalized sentence with a different classification arms again', () => {
  // Broad vs explicit: only the whitespace inside the explicit phrase differs.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办，马上 派。', 1_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.broad, true);
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办，马上派。', 2_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.broad, false);
    assert.equal(watchdog.snapshot().armed.requiredActions, 1);
    assert.deepEqual(watchdog.noteAssistantFinal('这个任务我来办，马上派。', 3_000), {
      kind: 'promise',
      armed: false,
      reason: 'duplicate-sentence',
    });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 1);
  }
  // requiredActions 1 vs 3 for the same whitespace-normalized sentence text.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('13条任务交给后端。', 1_000).armed, true);
    assert.equal(watchdog.snapshot().armed.requiredActions, 1);
    assert.deepEqual(watchdog.noteAssistantFinal('1 3条任务交给后端。', 2_000), { kind: 'promise', armed: true, reason: 'armed' });
    assert.equal(watchdog.snapshot().armed.requiredActions, 3);
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 1);
  }
});

test('state machine: item count caps at 5, count=0 keeps the existing text, and earlier actions can fulfill a promise before it arms', () => {
  // N = 5: four actions are not enough -> counted reminder 5/4 at the deadline.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('十件事交给后端。', 1_000).armed, true);
    assert.equal(watchdog.snapshot().armed.requiredActions, DISPATCH_PROMISE_MAX_ACTIONS);
    for (let index = 0; index < 4; index += 1) {
      const at = 2_000 + index * 100;
      watchdog.noteToolCall(at, `call-multi-${index}`);
      watchdog.noteTaskControlAction(at, index % 2 === 0 ? 'cancel' : 'update');
      watchdog.noteToolSettled(at + 50, `call-multi-${index}`);
    }
    assert.equal(watchdog.snapshot().armed.status, 'armed', '4 of 5 actions is not enough');
    const deadline = watchdog.snapshot().armed.deadlineAt;
    clock.advanceTo(deadline - 1);
    assert.equal(reminders.length, 0);
    clock.advanceTo(deadline);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(5, 4));
    assert.equal(reminders[0].requiredActions, 5);
    assert.equal(reminders[0].detectedActions, 4);
  }
  // N > 1 with zero detected actions keeps the existing reminder text.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('三件事交给后端。', 1_000).armed, true);
    clock.advanceTo(11_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].text, REMINDER);
    assert.equal(reminders[0].requiredActions, 3);
    assert.equal(reminders[0].detectedActions, 0);
  }
  // Two task-control actions in the 15 s BEFORE the sentence already reach N=2:
  // the promise is fulfilled and does not arm.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteTaskControlAction(500, 'cancel');
    watchdog.noteTaskControlAction(700, 'update');
    assert.deepEqual(watchdog.noteAssistantFinal('两条任务都交给后端。', 1_000), { kind: 'promise', armed: false, reason: 'actions-already-done' });
    clock.advanceTo(100_000);
    assert.equal(reminders.length, 0);
  }
});

test('state machine: reset clears pending promise, timer, seen sentences, cooldown and delegation lookback; task evidence survives', () => {
  const { watchdog, clock, reminders } = createHarness();
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  clock.advanceTo(5_000);
  watchdog.reset();
  assert.equal(watchdog.snapshot().armed, null);
  assert.equal(watchdog.snapshot().timerScheduled, false);
  assert.equal(watchdog.snapshot().reminderCount, 0);
  assert.equal(watchdog.snapshot().lastReminderAt, null);
  clock.advanceTo(100_000);
  assert.equal(reminders.length, 0, 'reset pending promise never fires');
  // Seen sentences were cleared: the same sentence can arm again after reset.
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 100_000).armed, true);
  clock.advanceTo(110_000);
  assert.equal(reminders.length, 1);
  // A new promise 5s after that reminder is still subject to the 30s cooldown
  // (deferred to 140000), proving the cooldown is per-reminder and not a cap.
  assert.equal(watchdog.noteAssistantFinal('好，我这就去派。', 115_000).armed, true);
  clock.advanceTo(125_000);
  assert.equal(reminders.length, 1, 'within 30s of the post-reset reminder: deferred');
  clock.advanceTo(140_000);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].triggeredAt, 140_000);
  assert.equal(REMINDER, reminders[1].text);
  // Delegation lookback cleared by reset: a delegation before reset does not
  // silence a sentence after reset.
  watchdog.noteDelegationCreated(141_000);
  watchdog.reset();
  assert.equal(watchdog.noteAssistantFinal('已经派好了。', 145_000).armed, true);
  clock.advanceTo(155_000);
  assert.equal(reminders.length, 3);
  // Task evidence is backend state and survives reset.
  watchdog.reset();
  watchdog.noteExistingTask(1_000, true);
  watchdog.reset();
  assert.equal(watchdog.noteAssistantFinal('现在已经派好了。', 200_000).armed, false);
  clock.advanceTo(300_000);
  assert.equal(reminders.length, 3);
});

test('state machine: reset clears the cooldown history (a reminder before reset does not delay one after it)', () => {
  const { watchdog, clock, reminders } = createHarness();
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 0).armed, true);
  clock.advanceTo(10_000);
  assert.equal(reminders.length, 1);
  assert.equal(watchdog.snapshot().lastReminderAt, 10_000);
  watchdog.reset();
  assert.equal(watchdog.snapshot().lastReminderAt, null);
  // New sentence at 12000 would have been deferred to 40000 by the old
  // cooldown; after reset it fires at its own deadline 22000.
  assert.equal(watchdog.noteAssistantFinal('好，我这就去派。', 12_000).armed, true);
  clock.advanceTo(21_999);
  assert.equal(reminders.length, 1);
  clock.advanceTo(22_000);
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].triggeredAt, 22_000);
  assert.equal(reminders[1].triggerReason, 'deadline');
});

test('state machine: paused / detached calls never trigger; manager pause via reset clears the pending promise', () => {
  // Pure suspension: paused at the deadline means no trigger; attaching again resumes.
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
    watchdog.noteCallPaused(2_000);
    assert.equal(watchdog.snapshot().paused, true);
    assert.equal(watchdog.snapshot().timerScheduled, false);
    clock.advanceTo(50_000);
    assert.equal(reminders.length, 0, 'never triggers while paused');
    watchdog.noteCallAttached(50_000);
    clock.advanceTo(50_000);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].triggeredAt, 50_000);
  }
  // Manager behavior: pause = noteCallPaused + reset; resume needs a NEW promise.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000);
    watchdog.noteCallPaused(2_000);
    watchdog.reset();
    clock.advanceTo(50_000);
    watchdog.noteCallAttached(50_000);
    clock.advanceTo(80_000);
    assert.equal(reminders.length, 0, 'the paused promise was cleared and does not fire after resume');
    assert.equal(watchdog.noteAssistantFinal('好，我立刻派。', 80_000).armed, true);
    clock.advanceTo(90_000);
    assert.equal(reminders.length, 1);
  }
  // Detached (call ended): no trigger; reset clears.
  {
    const { watchdog, clock, reminders } = createHarness();
    watchdog.noteAssistantFinal('我马上派。', 1_000);
    watchdog.noteCallDetached(2_000);
    watchdog.reset();
    clock.advanceTo(50_000);
    assert.equal(reminders.length, 0);
    assert.equal(watchdog.noteAssistantFinal('我马上派。', 60_000), undefined, 'no arming while detached');
  }
});

test('state machine: duplicate sentences do not re-arm or move the deadline; dispose clears the timer and stays inert', () => {
  const { watchdog, clock, reminders } = createHarness();
  assert.equal(watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  assert.deepEqual(watchdog.noteAssistantFinal('我马上派！', 6_000), { kind: 'promise', armed: false, reason: 'duplicate-sentence' });
  assert.equal(watchdog.snapshot().armed.deadlineAt, 11_000, 'duplicate did not move the deadline');
  clock.advanceTo(11_000);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].triggeredAt, 11_000);
  // Dispose clears an armed timer and ignores everything afterwards.
  const second = createHarness();
  assert.equal(second.watchdog.noteAssistantFinal('我马上派。', 1_000).armed, true);
  second.watchdog.dispose();
  assert.equal(second.watchdog.snapshot().disposed, true);
  assert.equal(second.watchdog.snapshot().timerScheduled, false);
  second.clock.advanceTo(100_000);
  assert.equal(second.reminders.length, 0);
  assert.equal(second.watchdog.noteAssistantFinal('已经派好了。', 200_000), undefined);
  second.watchdog.dispose(); // idempotent
  second.watchdog.reset();
  second.watchdog.noteDelegationCreated(300_000);
  second.clock.advanceTo(400_000);
  assert.equal(second.reminders.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Lightweight manager integration (fake MOSS connection)                     */
/* -------------------------------------------------------------------------- */

const FAST_EXECUTOR = {
  pickupGraceMs: 15,
  pollIntervalMs: 5,
  catchUpTimeoutMs: 400,
  cancelGraceMs: 100,
  waitTimeoutMs: 500,
};

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

function createFakeCtx(dsh) {
  const credentials = new Map([['MOSS_LIVE_API_KEY', API_KEY]]);
  return {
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
    logger: quietLogger,
    on: () => () => {},
    get: () => undefined,
    effect(fn) { const disposer = fn(); return () => { try { disposer?.(); } catch { /* ignore */ } }; },
    fiber: {},
  };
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
    this.sessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'moss-fake-watchdog-1';
    this.state = 'attached';
    return { sessionId: this.sessionId, requested: null, reconnected: false, sameSession: false };
  }
  async configure() { return { ok: true }; }
  async close() {
    this.state = 'closed';
    return { graceful: true, sessionClosed: true, forced: false };
  }
  /** Existing unbound standalone commentary (the only voice path the watchdog may use). */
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

const REMINDER_FILTER = (text) => text === REMINDER;

async function withManager(fn, overrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'moss-watchdog-dispatch-'));
  const dsh = createMockDsh({
    allowed: ['s1'],
    snapshots: { s1: '测试会话' },
    sessions: [{ sessionId: 's1', title: '测试会话', cwd: 'D:\\work\\watchdog', updatedAt: 1000 }],
    workspaces: [{ id: 'ws-watchdog', path: 'D:\\work\\watchdog', title: 'Watchdog', sessionIds: ['s1'] }],
  });
  const store = new JsonStore({ dataDir: dir });
  const conn = new FakeConnection();
  const manager = new GlobalVoiceManager({
    ctx: createFakeCtx(dsh),
    store,
    connectionFactory: () => conn,
    mossUrl: 'ws://fake.invalid/realtime',
    logger: quietLogger,
    now: Date.now,
    createToolRegistry: () => dsh.tools,
    executorOptions: FAST_EXECUTOR,
    playbackCompletedGraceMs: 60_000,
    disposeDrainMs: 800,
    // Keep the real default 10s/30s/120s/15s out of the test loop only.
    dispatchWatchdog: {
      graceMs: 60,
      cooldownMs: 150,
      recentTaskWindowMs: 2_000,
      delegationLookbackMs: 400,
      ...(overrides.dispatchWatchdog ?? {}),
    },
  });
  try {
    await manager.ensureReady();
    await manager.updateSettings({
      allowedSessionIds: ['s1'],
      profile: { ...DEFAULT_PROFILE, wakePolicy: 'none' },
      timelineReceipts: false,
    });
    await manager.startCall();
    await fn({ manager, dsh, store, conn, dir });
  } finally {
    try { await manager.stopCall(); } catch { /* ignore */ }
    try { await manager.dispose(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
}

/** Deliver one finalized assistant caption through the normal inbound frame path. */
function finalAssistant(conn, text, runId) {
  conn.emit('frame', { action: 'output.transcript.done', data: { text, run_id: runId } });
}

/** Deliver one inbound delegation-created frame through the normal frame path. */
function delegationCreated(conn, id) {
  conn.emit('frame', {
    action: 'session.delegation.created',
    data: {
      event_id: `evt_${id}`,
      delegation: { id, target: 'client', type: 'delegation' },
      purpose: 'task',
      objective: 'mock objective',
      offset_ms: 100,
      owner_turn_id: '1',
    },
  });
}

/**
 * Create a REAL task inside this manager instance: the frame (watchdog
 * evidence) plus the connection event the delegation layer listens to. Needs
 * a selected target, otherwise the delegation is failed immediately.
 */
function realDelegation(conn, id) {
  delegationCreated(conn, id);
  conn.emit('delegation-created', {
    event_id: `evt_${id}`,
    delegation: { id, target: 'client', type: 'delegation' },
    purpose: 'task',
    objective: 'mock objective',
  });
}

function reminderCount(conn) {
  return conn.commentary.filter(REMINDER_FILTER).length;
}

/** Task id the manager created in memory (and persisted) for one delegation. */
async function taskIdFor(store, delegationId) {
  let taskId;
  await waitUntil(async () => {
    const task = (await store.list()).find((entry) => entry.delegationId === delegationId);
    if (task === undefined) return false;
    taskId = task.taskId;
    return true;
  }, { timeoutMs: 3000, intervalMs: 5 });
  return taskId;
}

test('integration: promise with no delegation -> the existing unbound commentary path receives the factual reminder (Outbox untouched); a prior read-only query tool call does not suppress it', async () => {
  await withManager(async ({ manager, conn }) => {
    assert.equal(manager.getCallState(), 'attached');
    // A read-only foreground tool call BEFORE the promise: the exact
    // "checked tasks, then said I would dispatch, then did not" path.
    conn.emit('function-call', { callId: 'call_query_1', name: 'concertante_voice_tasks', arguments: '{}', responseId: 'run_query_1' });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });

    const before = conn.commentary.filter(REMINDER_FILTER).length;
    finalAssistant(conn, INCIDENT_TEXT, 'run_watchdog_positive_1');
    await waitUntil(() => reminderCount(conn) === before + 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(200);
    assert.equal(reminderCount(conn), before + 1, 'exactly one reminder for the promise');
    const sent = conn.commentary.filter(REMINDER_FILTER);
    assert.equal(sent[sent.length - 1], REMINDER);
    // It went through sendStandaloneCommentary (unbound commentary), never the
    // delegation Outbox: no append frame carries the reminder.
    assert.equal(conn.appends.some((frame) => JSON.stringify(frame).includes(REMINDER)), false, 'reminder is not an Outbox/append frame');
    assert.equal(conn.appends.some((frame) => JSON.stringify(frame).includes('后台任务被创建')), false);
    // No new diagnostics fields were added.
    const state = await manager.getState();
    assert.equal(state.diagnostics.moss.dispatchPromiseWatchdog, undefined);
  });
});

test('integration: a delegation created after the promise -> no reminder reaches the commentary path', async () => {
  await withManager(async ({ manager, conn }) => {
    assert.equal(manager.getCallState(), 'attached');
    finalAssistant(conn, '好，我马上派给后端去查。', 'run_watchdog_negative_after');
    await delay(20);
    delegationCreated(conn, 'dlg_watchdog_after_1');
    await delay(250);
    assert.equal(reminderCount(conn), 0);
    const state = await manager.getState();
    assert.equal(state.diagnostics.moss.delegationEvents.length, 1);
  });
});

test('integration: a delegation created shortly before the sentence -> treated as already dispatched, no reminder', async () => {
  await withManager(async ({ manager, conn }) => {
    assert.equal(manager.getCallState(), 'attached');
    delegationCreated(conn, 'dlg_watchdog_before_1');
    await delay(10);
    finalAssistant(conn, '已经派好了，都安排好了。', 'run_watchdog_negative_before');
    await delay(250);
    assert.equal(reminderCount(conn), 0);
  });
});

test('integration: a fallback (reason !== done) finalization containing a promise never arms; an authoritative done caption with the same promise does', async () => {
  await withManager(async ({ manager, conn }) => {
    assert.equal(manager.getCallState(), 'attached');
    const before = reminderCount(conn);
    // response.interrupted without output.transcript.done -> the manager
    // finalizes the caption through finalizeAssistantFallback with
    // reason='interrupted' (not 'done'). Even though the text is a clean
    // promise, it must NOT arm the watchdog.
    conn.emit('frame', {
      action: 'response.interrupted',
      data: { text: '好，那我马上派给后端去查。', run_id: 'run_watchdog_fallback_1', reason: 'user_interrupt' },
    });
    await delay(250);
    assert.equal(reminderCount(conn), before, 'fallback finalization never arms the watchdog');
    const afterFallback = await manager.getState();
    assert.equal(afterFallback.diagnostics.transcriptFallbackFinalized, 1, 'the interrupted fallback really finalized a caption');
    assert.ok(afterFallback.diagnostics.assistantTranscriptsFinalized >= 1);
    // Control: the authoritative output.transcript.done path (reason='done')
    // with a promise still arms and fires after the grace.
    finalAssistant(conn, INCIDENT_TEXT, 'run_watchdog_fallback_control_1');
    await waitUntil(() => reminderCount(conn) === before + 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(150);
    assert.equal(reminderCount(conn), before + 1, 'done caption armed exactly one reminder');
  });
});

test('integration: task-control calls count only on success - a failed update stays armed and reminds; a successful cancel fulfills the promise', async () => {
  // Failed update (unknown taskId -> not-found text, ok:false): must NOT count
  // as a backend action, so the explicit promise still reminds.
  await withManager(async ({ conn }) => {
    finalAssistant(conn, '我马上派给后端去处理它。', 'run_watchdog_update_fail');
    await delay(5);
    conn.emit('function-call', {
      callId: 'call_update_fail_1',
      name: 'concertante_voice_task_update',
      arguments: JSON.stringify({ taskId: 'vt-does-not-exist', message: '补充说明' }),
      responseId: 'run_watchdog_update_fail',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    assert.match(conn.submitted[0].output, /^未找到任务 /);
    await waitUntil(() => reminderCount(conn) === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(150);
    assert.equal(reminderCount(conn), 1, 'a failed update never resolves the promise; the reminder fires once');
  });
  // Successful cancel of a queued task: ok:true counts as one backend action
  // and resolves an explicit N=1 promise (no reminder).
  // The task must live in this manager instance (a real delegation-created
  // frame): `cancelTaskLocally` reports `ambiguous` for records that exist
  // only in the persisted store. The look-back is 0 so the delegation created
  // just before the promise does not count as "already dispatched".
  await withManager(async ({ manager, conn, store }) => {
    await manager.setCurrentTarget('s1');
    realDelegation(conn, 'dlg_watchdog_cancel_1');
    const taskId = await taskIdFor(store, 'dlg_watchdog_cancel_1');
    finalAssistant(conn, '我马上派给后端去取消它。', 'run_watchdog_cancel_ok');
    await delay(5);
    conn.emit('function-call', {
      callId: 'call_cancel_ok_1',
      name: 'concertante_voice_task_cancel',
      arguments: JSON.stringify({ taskId }),
      responseId: 'run_watchdog_cancel_ok',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    // Wait until the task really reaches its terminal state in the store, so
    // the output assertion below proves a confirmed cancellation (not merely
    // "cancel requested / not yet confirmed").
    await waitUntil(async () => {
      const task = (await store.list()).find((entry) => entry.taskId === taskId);
      return task?.status === 'cancelled';
    }, { timeoutMs: 3000, intervalMs: 5 });
    const output = conn.submitted[0].output;
    assert.match(output, /^已取消/, output);
    assert.doesNotMatch(output, /尚未确认/, output);
    await delay(250);
    assert.equal(reminderCount(conn), 0, 'a successful cancel fulfills the explicit promise');
  }, { dispatchWatchdog: { delegationLookbackMs: 0 } });
});

/** Deliver one finalized USER transcript turn through the normal inbound frame path. */
function finalUser(conn, text, turn) {
  conn.emit('frame', { action: 'input.transcript.done', data: { turn, text } });
}

/** Deliver one live USER transcript DRAFT through the normal inbound frame path. */
function draftUser(conn, text, turn) {
  conn.emit('frame', { action: 'input.transcript.updated', data: { turn, text } });
}

const SUPPLEMENT_FILTER = (text) => text === DISPATCH_SUPPLEMENT_REMINDER_TEXT;

test('integration: finalized user supplement with active-task evidence arms and reminds on the commentary path; a live draft never arms', async () => {
  await withManager(async ({ manager, conn }) => {
    assert.equal(manager.getCallState(), 'attached');
    // A delegation just created is active-task evidence (the look-back is 400 ms here).
    delegationCreated(conn, 'dlg_watchdog_supp_1');
    await delay(5);
    // Draft only: never arms.
    draftUser(conn, '让他顺便关注一下航班', 'u-draft-supp-1');
    await delay(30);
    assert.equal(conn.commentary.filter(SUPPLEMENT_FILTER).length, 0);
    // Finalized user text: arms; no update/cancel/delegation -> one reminder after the 60 ms grace.
    finalUser(conn, '让他顺便关注一下航班', 'u-final-supp-1');
    await waitUntil(() => conn.commentary.filter(SUPPLEMENT_FILTER).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(200);
    assert.equal(conn.commentary.filter(SUPPLEMENT_FILTER).length, 1, 'exactly one supplement reminder');
    assert.equal(reminderCount(conn), 0, 'the supplement reminder is distinct from the dispatch reminder');
    // It went through sendStandaloneCommentary, never the delegation Outbox.
    assert.equal(conn.appends.some((frame) => JSON.stringify(frame).includes('补充说明')), false);
    // No new diagnostics fields were added.
    const state = await manager.getState();
    assert.equal(state.diagnostics.moss.dispatchPromiseWatchdog, undefined);
  });
});

test('integration: user supplement is resolved by a successful cancel, but a failed update or a tasks-list query does not resolve it', async () => {
  // Successful cancel of a task this instance really owns -> resolved, no
  // supplement reminder.
  await withManager(async ({ manager, conn, store }) => {
    await manager.setCurrentTarget('s1');
    realDelegation(conn, 'dlg_watchdog_supp_cancel_2');
    const taskId = await taskIdFor(store, 'dlg_watchdog_supp_cancel_2');
    await delay(5);
    finalUser(conn, '让他顺便关注一下航班', 'u-supp-cancel');
    await delay(5);
    conn.emit('function-call', {
      callId: 'call_supp_cancel_1',
      name: 'concertante_voice_task_cancel',
      arguments: JSON.stringify({ taskId }),
      responseId: 'run_supp_cancel',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    await waitUntil(async () => {
      const task = (await store.list()).find((entry) => entry.taskId === taskId);
      return task?.status === 'cancelled';
    }, { timeoutMs: 3000, intervalMs: 5 });
    const output = conn.submitted[0].output;
    assert.match(output, /^已取消/, output);
    assert.doesNotMatch(output, /尚未确认/, output);
    await delay(250);
    assert.equal(conn.commentary.filter(SUPPLEMENT_FILTER).length, 0, 'a successful cancel resolves the supplement');
  });
  // Failed task_update (unknown taskId): not resolved -> supplement reminder fires.
  await withManager(async ({ conn }) => {
    delegationCreated(conn, 'dlg_watchdog_supp_update_fail_1');
    await delay(5);
    finalUser(conn, '让他顺便关注一下航班', 'u-supp-update-fail');
    await delay(5);
    conn.emit('function-call', {
      callId: 'call_supp_update_fail_1',
      name: 'concertante_voice_task_update',
      arguments: JSON.stringify({ taskId: 'vt-does-not-exist', message: '补充：关注航班' }),
      responseId: 'run_supp_update_fail',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    assert.match(conn.submitted[0].output, /^未找到任务 /);
    await waitUntil(() => conn.commentary.filter(SUPPLEMENT_FILTER).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(150);
    assert.equal(conn.commentary.filter(SUPPLEMENT_FILTER).length, 1, 'a failed update never resolves a supplement');
  });
  // Only a tasks-list query (foreground tool call): not resolved -> reminder fires.
  await withManager(async ({ conn }) => {
    delegationCreated(conn, 'dlg_watchdog_supp_query_1');
    await delay(5);
    finalUser(conn, '让他顺便关注一下航班', 'u-supp-query');
    await delay(5);
    conn.emit('function-call', {
      callId: 'call_supp_tasks_1',
      name: 'concertante_voice_tasks',
      arguments: '{}',
      responseId: 'run_supp_query',
    });
    await waitUntil(() => conn.submitted.length >= 1, { timeoutMs: 3000, intervalMs: 5 });
    await waitUntil(() => conn.commentary.filter(SUPPLEMENT_FILTER).length === 1, { timeoutMs: 3000, intervalMs: 5 });
    await delay(200);
    assert.equal(conn.commentary.filter(SUPPLEMENT_FILTER).length, 1, 'a tasks query never resolves a supplement');
  });
});

test('state machine: instance-level looseVerbsEnabled overrides the module switch (true on / false off / undefined follows module)', () => {
  const sentence = '好的，我这就设上提醒。';
  assert.equal(WATCHDOG_LOOSE_VERBS_ENABLED, false, 'module loose-verbs switch defaults to off');

  // Module off + instance true: the loose hit arms and reminds.
  {
    const { watchdog, clock, reminders } = createHarness({ looseVerbsEnabled: true });
    const decision = watchdog.noteAssistantFinal(sentence, 0);
    assert.equal(decision?.armed, true);
    clock.advanceTo(10_000);
    assert.equal(reminders.length, 1);
  }
  // Module off + instance omitted: follows the module switch (strict only).
  {
    const { watchdog, clock, reminders } = createHarness();
    assert.equal(watchdog.noteAssistantFinal(sentence, 0), undefined);
    clock.advanceTo(10_000);
    assert.equal(reminders.length, 0);
  }
  // Module on + instance false: loose screening stays off for this instance.
  setWatchdogLooseVerbsEnabled(true);
  try {
    const disabled = createHarness({ looseVerbsEnabled: false });
    assert.equal(disabled.watchdog.noteAssistantFinal(sentence, 0), undefined);
    disabled.clock.advanceTo(10_000);
    assert.equal(disabled.reminders.length, 0);
    // Module on + instance omitted: follows the module switch (loose hit arms).
    const inherited = createHarness();
    assert.equal(inherited.watchdog.noteAssistantFinal(sentence, 0)?.armed, true);
  } finally {
    setWatchdogLooseVerbsEnabled(false);
  }
});
