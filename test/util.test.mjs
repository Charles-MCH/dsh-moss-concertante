// Unit tests for src/util.ts — run against the compiled dist/util.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  redactSecrets,
  scrubAll,
  clampAppendContent,
  buildTemplateSummary,
  RateLimiter,
  shortId,
  nowIso,
  sleep,
  sha256Hex,
  APPEND_CONTENT_MAX_CHARS,
  TEMPLATE_SUMMARY_MAX_CHARS,
} from '../dist/util.js';

const cp = (s) => Array.from(s);
const T = 1_700_000_000_000;
const T_ISO = '2023-11-14T22:13:20.000Z';

function summaryRecord(overrides = {}) {
  return {
    targetTitle: '部署脚本',
    taskId: 'abcd1234efgh5678',
    status: 'completed',
    result: '已上线',
    updatedAt: T,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// redactSecrets
// ---------------------------------------------------------------------------

test('redactSecrets replaces every occurrence of every secret', () => {
  const text = 'key=sk-123 token=abc456 again key=sk-123';
  assert.equal(
    redactSecrets(text, ['sk-123', 'abc456']),
    'key=<redacted> token=<redacted> again key=<redacted>',
  );
});

test('redactSecrets ignores empty and non-string secrets', () => {
  assert.equal(
    redactSecrets('hello world', ['', 'world', null, undefined, 42]),
    'hello <redacted>',
  );
  assert.equal(redactSecrets('hello', ['']), 'hello');
  assert.equal(redactSecrets('hello', []), 'hello');
  assert.equal(redactSecrets('', ['secret']), '');
});

test('redactSecrets matches regex metacharacters literally', () => {
  const secret = 'a.b*c+d?(e)[f]{g}^$|\\';
  const out = redactSecrets(`before ${secret} after aXb`, [secret]);
  assert.equal(out, 'before <redacted> after aXb');
});

test('redactSecrets prefers the longest secret and never leaks partial overlaps', () => {
  assert.equal(redactSecrets('abcdef abc ab', ['abc', 'abcdef', 'ab']), '<redacted> <redacted> <redacted>');
  // Even when the short secret is listed first, the longer one wins.
  assert.equal(redactSecrets('token=abcdef.', ['abc', 'abcdef']), 'token=<redacted>.');
});

test('redactSecrets does not re-scan the replacement placeholder', () => {
  const out = redactSecrets('secret and <redacted> plus secret', ['secret', '<redacted>']);
  assert.equal(out, '<redacted> and <redacted> plus <redacted>');
  // A secret that looks like the placeholder alone must not nest placeholders.
  assert.equal(redactSecrets('<redacted>', ['<redacted>']), '<redacted>');
});

test('redactSecrets handles unicode secrets and text without matches', () => {
  assert.equal(
    redactSecrets('口令是：密语123，再说一次密语123！', ['密语123']),
    '口令是：<redacted>，再说一次<redacted>！',
  );
  assert.equal(redactSecrets('nothing to hide', ['moss-key']), 'nothing to hide');
});

test('redactSecrets masks the union of overlapping/adjacent secret intervals', () => {
  // Overlapping secrets: abcd [0,4) and cdef [2,6) in abcdef -> one full mask, no tail leak.
  assert.equal(redactSecrets('abcdef', ['abcd', 'cdef']), '<redacted>');
  assert.equal(redactSecrets('abcdef', ['cdef', 'abcd']), '<redacted>');
  assert.equal(redactSecrets('xxabcdefyy', ['abcd', 'cdef']), 'xx<redacted>yy');
  assert.equal(redactSecrets('xxabcdefyy', ['abcd', 'cdef']).includes('ef'), false);
  // Self-overlapping repeated occurrences (aa in aaa) and containment.
  assert.equal(redactSecrets('aaa', ['aa']), '<redacted>');
  assert.equal(redactSecrets('zabcdz', ['abc', 'abcd', 'bc']), 'z<redacted>z');
  // Chain of overlapping matches across three secrets.
  assert.equal(redactSecrets('123456789', ['1234', '3456', '5678']), '<redacted>9');
  // Touching intervals are merged too; distinct non-touching intervals stay separate.
  assert.equal(redactSecrets('abcdef', ['abc', 'def']), '<redacted>');
  assert.equal(redactSecrets('abcXdef', ['abc', 'def']), '<redacted>X<redacted>');
  // Placeholder text is never re-scanned; touching matches form one masked union.
  assert.equal(redactSecrets('secret<redacted>secret', ['secret', '<redacted>']), '<redacted>');
  assert.equal(redactSecrets('secret and <redacted> plus secret', ['secret', '<redacted>']), '<redacted> and <redacted> plus <redacted>');
});

test('scrubAll fails closed when the secret set cannot be enumerated', () => {
  const throwingIterable = {
    [Symbol.iterator]() {
      throw new Error('secret store unavailable');
    },
  };
  assert.equal(scrubAll('my-moss-key-is-visible', throwingIterable), '<redacted>');
  function* partialThenThrow() {
    yield 'known-secret';
    throw new Error('iterator broke mid-way');
  }
  assert.equal(scrubAll('known-secret plus unknown-secret', partialThenThrow()), '<redacted>');
  // Non-iterable garbage also fails closed rather than returning raw text.
  assert.equal(scrubAll('raw text', 42), '<redacted>');
  // A throwing Symbol.iterator getter is also caught (scrubAll never throws).
  const throwingGetter = Object.defineProperty({}, Symbol.iterator, {
    get() {
      throw new Error('getter exploded');
    },
  });
  assert.equal(scrubAll('raw with throwing getter', throwingGetter), '<redacted>');
  // Normal paths are unchanged.
  assert.equal(scrubAll('hide known-secret now', new Set(['known-secret'])), 'hide <redacted> now');
  assert.equal(scrubAll('nothing', []), 'nothing');
  assert.equal(scrubAll(undefined, ['x']), undefined);
});

// ---------------------------------------------------------------------------
// clampAppendContent
// ---------------------------------------------------------------------------

test('clampAppendContent leaves fitting text unchanged', () => {
  assert.equal(clampAppendContent('short text', 20), 'short text');
  assert.equal(clampAppendContent('12345', 5), '12345');
  assert.equal(clampAppendContent('', 5), '');
  assert.equal(clampAppendContent('123456', 5), '1234…');
});

test('clampAppendContent truncates Chinese text by code point and includes the ellipsis in the budget', () => {
  const out = clampAppendContent('你好世界和平', 4);
  assert.equal(out, '你好世…');
  assert.equal(cp(out).length, 4);
  const long = clampAppendContent('中'.repeat(10), 5);
  assert.equal(long, '中中中中…');
  assert.equal(cp(long).length, 5);
});

test('clampAppendContent counts emoji as single Unicode characters and never splits surrogate pairs', () => {
  const out = clampAppendContent('😀'.repeat(10), 5);
  assert.equal(out, '😀😀😀😀…');
  assert.equal(cp(out).length, 5);
  assert.equal(out.isWellFormed(), true);
  assert.equal(out.includes('\uFFFD'), false);

  const mixed = clampAppendContent('a😀b😀c', 4);
  assert.equal(mixed, 'a😀b…');
  assert.equal(cp(mixed).length, 4);
  assert.equal(mixed.isWellFormed(), true);

  // A naive UTF-16 slice would cut the last emoji in half; Array.from must not.
  const longEmoji = clampAppendContent('😀'.repeat(2000), 1999);
  assert.equal(cp(longEmoji).length, 1999);
  assert.equal(longEmoji.isWellFormed(), true);
  assert.equal(longEmoji.endsWith('…'), true);
  assert.equal(longEmoji.includes('\uFFFD'), false);
});

test('clampAppendContent defaults to 2000 Unicode characters', () => {
  assert.equal(APPEND_CONTENT_MAX_CHARS, 2000);
  const ascii = clampAppendContent('a'.repeat(2500));
  assert.equal(ascii.length, 2000);
  assert.equal(ascii, 'a'.repeat(1999) + '…');

  const chinese = clampAppendContent('字'.repeat(2500));
  assert.equal(cp(chinese).length, 2000);
  assert.equal(chinese, '字'.repeat(1999) + '…');

  const exact = '字'.repeat(2000);
  assert.equal(clampAppendContent(exact), exact);
});

test('clampAppendContent handles tiny and zero budgets', () => {
  assert.equal(clampAppendContent('hello', 0), '');
  assert.equal(clampAppendContent('hello', -3), '');
  assert.equal(clampAppendContent('hello', 1), '…');
  assert.equal(clampAppendContent('a', 1), 'a');
  assert.equal(clampAppendContent('hello', 2), 'h…');
});

// ---------------------------------------------------------------------------
// buildTemplateSummary
// ---------------------------------------------------------------------------

test('buildTemplateSummary returns an empty string for no records', () => {
  assert.equal(buildTemplateSummary([]), '');
  assert.equal(buildTemplateSummary([], 100), '');
});

test('buildTemplateSummary renders one fixed-format line per task', () => {
  assert.equal(
    buildTemplateSummary([summaryRecord()]),
    `[部署脚本·abcd1234] completed ${T_ISO} 已上线`,
  );
  assert.equal(
    buildTemplateSummary([summaryRecord({ status: 'running', result: undefined })]),
    `[部署脚本·abcd1234] running ${T_ISO}`,
  );
  assert.equal(
    buildTemplateSummary([summaryRecord({ targetTitle: '备份', taskId: 'backup01', status: 'failed', result: undefined, uncertainty: '连接超时' })]),
    `[备份·backup01] failed ${T_ISO} 连接超时`,
  );
  assert.equal(
    buildTemplateSummary([
      summaryRecord({
        targetTitle: '迁移',
        taskId: 'migrate1',
        status: 'ambiguous',
        result: '已写入 3 行',
        uncertainty: '是否写完未知',
      }),
    ]),
    `[迁移·migrate1] ambiguous ${T_ISO} 已写入 3 行；不确定：是否写完未知`,
  );
});

test('buildTemplateSummary keeps multiple tasks in input order, one line each', () => {
  const records = [
    summaryRecord({ taskId: 'task0001aaaa', targetTitle: '任务一', status: 'completed', result: '完成' }),
    summaryRecord({ taskId: 'task0002bbbb', targetTitle: '任务二', status: 'failed', result: undefined, uncertainty: '超时' }),
    summaryRecord({ taskId: 'task0003', targetTitle: '任务三', status: 'queued', result: undefined }),
  ];
  const out = buildTemplateSummary(records);
  assert.deepEqual(out.split('\n'), [
    `[任务一·task0001] completed ${T_ISO} 完成`,
    `[任务二·task0002] failed ${T_ISO} 超时`,
    `[任务三·task0003] queued ${T_ISO}`,
  ]);
});

test('buildTemplateSummary collapses newlines so data cannot forge extra task rows', () => {
  const out = buildTemplateSummary([
    summaryRecord({
      targetTitle: '恶意\n[伪造·x] completed 假结果',
      result: '第一行\r\n第二行\t结束',
    }),
  ]);
  assert.equal(out.split('\n').length, 1);
  assert.equal(out, `[恶意 [伪造·x] completed 假结果·abcd1234] completed ${T_ISO} 第一行 第二行 结束`);
});

test('buildTemplateSummary truncates long titles and results per field', () => {
  const out = buildTemplateSummary([
    summaryRecord({ targetTitle: '标'.repeat(100), result: '果'.repeat(400) }),
  ]);
  const [line] = out.split('\n');
  assert.equal(line.isWellFormed(), true);
  // Title: 39 chars + ellipsis inside the 40-char field cap.
  assert.equal(line.startsWith(`[${'标'.repeat(39)}…·abcd1234] completed ${T_ISO} `), true);
  // Detail: 199 chars + ellipsis inside the 200-char field cap.
  assert.equal(line.endsWith(`${'果'.repeat(199)}…`), true);
  assert.equal(line.includes('标'.repeat(40)), false);
  assert.equal(line.includes('果'.repeat(200)), false);
});

test('buildTemplateSummary handles missing title/id fields and ignores extra fields', () => {
  const out = buildTemplateSummary([
    summaryRecord({ targetTitle: '', taskId: '', status: 'cancelled', result: undefined, updatedAt: 0 }),
    summaryRecord({ targetTitle: '   ', taskId: 'z', status: 'completed', result: 'ok' }),
  ]);
  assert.deepEqual(out.split('\n'), ['[未命名·-] cancelled', `[未命名·z] completed ${T_ISO} ok`]);
});

test('buildTemplateSummary includes a controlled-length UTC time field and omits invalid times', () => {
  assert.equal(
    buildTemplateSummary([summaryRecord({ updatedAt: 0, result: undefined })]),
    `[部署脚本·abcd1234] completed`,
  );
  for (const bad of [-1, NaN, Infinity, -Infinity, undefined, null, '2023-01-01']) {
    const out = buildTemplateSummary([summaryRecord({ updatedAt: bad, status: 'running', result: undefined })]);
    assert.equal(out, '[部署脚本·abcd1234] running', `time ${String(bad)} should be omitted`);
    assert.equal(out.includes('Invalid Date'), false);
  }
  // Out-of-range/extreme dates are clamped to the fixed 24-code-point time budget.
  const extreme = buildTemplateSummary([summaryRecord({ updatedAt: 8.64e15, status: 'running', result: undefined })]);
  const timeToken = extreme.split(' ')[2];
  assert.ok(cp(timeToken).length <= 24, `time token ${timeToken} exceeds 24 code points`);
  assert.equal(extreme.includes('Invalid Date'), false);
  // Time sits between status and detail.
  assert.equal(
    buildTemplateSummary([summaryRecord({ updatedAt: Date.UTC(2024, 0, 2, 3, 4, 5, 6) })]),
    '[部署脚本·abcd1234] completed 2024-01-02T03:04:05.006Z 已上线',
  );
});

test('buildTemplateSummary total length never exceeds 2000 Unicode characters', () => {
  assert.equal(TEMPLATE_SUMMARY_MAX_CHARS, 2000);
  const records = Array.from({ length: 60 }, (_, i) =>
    summaryRecord({
      taskId: `task-${String(i).padStart(4, '0')}-abcdef`,
      targetTitle: `第${i}个很长的目标任务标题😀`.repeat(3),
      status: 'completed',
      result: `结果${i}：` + '😀长文本'.repeat(60),
    }),
  );
  const out = buildTemplateSummary(records);
  assert.ok(cp(out).length <= 2000, `length ${cp(out).length} exceeds 2000`);
  assert.ok(cp(out).length > 1900, 'should use most of the budget');
  assert.equal(out.isWellFormed(), true);
  assert.equal(out.includes('\uFFFD'), false);
  assert.ok(out.startsWith('[第0个很长的目标'));
  const lines = out.split('\n');
  assert.ok(lines.length >= 2 && lines.length < records.length);
  assert.ok(lines.at(-1).endsWith('…'));
  // Earlier lines are complete task lines, each starting with its own [title·id].
  for (const line of lines.slice(0, -1)) assert.match(line, /^\[第\d+个很长的目标任务标题😀/);
});

test('buildTemplateSummary respects explicit maxChars budgets without splitting surrogates', () => {
  const one = summaryRecord({ taskId: 'abcd1234', targetTitle: '部署脚本', result: '已上线' });
  const full = `[部署脚本·abcd1234] completed ${T_ISO} 已上线`;
  assert.equal(buildTemplateSummary([one], cp(full).length), full);
  assert.equal(buildTemplateSummary([one], 12), cp(full).slice(0, 11).join('') + '…');
  assert.equal(cp(buildTemplateSummary([one], 12)).length, 12);
  assert.equal(buildTemplateSummary([one], 1), '…');
  assert.equal(buildTemplateSummary([one], 0), '');
  assert.equal(buildTemplateSummary([one], -5), '');

  // Two lines with a budget that only fits the first line plus the newline.
  const second = summaryRecord({ taskId: 'second01', targetTitle: '二号', result: '完成' });
  const both = buildTemplateSummary([one, second]);
  const firstLine = both.split('\n')[0];
  assert.equal(buildTemplateSummary([one, second], cp(firstLine).length + 1), firstLine);
  const tight = buildTemplateSummary([one, second], cp(firstLine).length + 2);
  assert.equal(cp(tight).length, cp(firstLine).length + 2);
  assert.equal(tight, `${firstLine}\n…`);

  // Emoji at the cut point stays well-formed.
  const emoji = summaryRecord({ taskId: 'emoji001', targetTitle: '😀'.repeat(60), result: '😀'.repeat(300) });
  const clipped = buildTemplateSummary([emoji], 33);
  assert.equal(cp(clipped).length, 33);
  assert.equal(clipped.isWellFormed(), true);
  assert.ok(clipped.endsWith('…'));
});

// ---------------------------------------------------------------------------
// shortId / nowIso / sha256Hex
// ---------------------------------------------------------------------------

test('shortId returns the first 8 characters', () => {
  assert.equal(shortId('1234567890abcdef'), '12345678');
  assert.equal(shortId('abc'), 'abc');
  assert.equal(shortId(''), '');
  assert.equal(shortId('😀😀😀😀😀😀😀😀😀'), '😀😀😀😀😀😀😀😀');
});

test('nowIso returns the current time as ISO-8601 UTC', () => {
  const before = Date.now();
  const iso = nowIso();
  const after = Date.now();
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const parsed = Date.parse(iso);
  assert.ok(parsed >= before - 1000 && parsed <= after + 1000);
  assert.equal(new Date(parsed).toISOString(), iso);
});

test('sha256Hex matches known SHA-256 vectors and hashes UTF-8', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const unicode = '你好，MOSS 😀';
  assert.equal(sha256Hex(unicode), createHash('sha256').update(unicode, 'utf8').digest('hex'));
  assert.match(sha256Hex('token-value'), /^[0-9a-f]{64}$/);
  assert.notEqual(sha256Hex('a'), sha256Hex('b'));
});

// ---------------------------------------------------------------------------
// RateLimiter
// ---------------------------------------------------------------------------

test('RateLimiter with default burst=1 enforces the minimum interval', () => {
  let t = 1000;
  const limiter = new RateLimiter({ minIntervalMs: 100, now: () => t });
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  t = 1099;
  assert.equal(limiter.tryAcquire(), false);
  t = 1100;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Fractional tokens accumulate: 150ms after the last acquire is 1.5 tokens.
  t = 1250;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  t = 1300;
  assert.equal(limiter.tryAcquire(), false);
  t = 1349;
  assert.equal(limiter.tryAcquire(), false);
  t = 1350;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  t = 1449;
  assert.equal(limiter.tryAcquire(), false);
  t = 1450;
  assert.equal(limiter.tryAcquire(), true);
});

test('RateLimiter burst allows a short burst then refills one token per interval', () => {
  let t = 0;
  const limiter = new RateLimiter({ minIntervalMs: 100, burst: 3, now: () => t });
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  t = 99;
  assert.equal(limiter.tryAcquire(), false);
  t = 100;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Bucket never exceeds burst capacity even after a long idle period.
  t = 100_000;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
});

test('RateLimiter instances are independent (no module-level state)', () => {
  let t = 0;
  const a = new RateLimiter({ minIntervalMs: 100, now: () => t });
  const b = new RateLimiter({ minIntervalMs: 100, now: () => t });
  assert.equal(a.tryAcquire(), true);
  assert.equal(a.tryAcquire(), false);
  assert.equal(b.tryAcquire(), true);
  assert.equal(b.tryAcquire(), false);
  t = 100;
  assert.equal(a.tryAcquire(), true);
  assert.equal(b.tryAcquire(), true);
});

test('RateLimiter with minIntervalMs 0 never blocks and validates bad options', () => {
  const unlimited = new RateLimiter({ minIntervalMs: 0, burst: 1, now: () => 5 });
  for (let i = 0; i < 20; i++) assert.equal(unlimited.tryAcquire(), true);

  assert.throws(() => new RateLimiter({ minIntervalMs: -1 }), RangeError);
  assert.throws(() => new RateLimiter({ minIntervalMs: NaN }), RangeError);
  assert.throws(() => new RateLimiter({ minIntervalMs: Infinity }), RangeError);
  assert.throws(() => new RateLimiter({ minIntervalMs: 10, burst: 0 }), RangeError);
  assert.throws(() => new RateLimiter(undefined), TypeError);
});

test('RateLimiter works against the real clock', async () => {
  const limiter = new RateLimiter({ minIntervalMs: 25 });
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  await sleep(40);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
});

test('RateLimiter.refund returns a token after a failed delivery without exceeding burst', () => {
  let t = 1000;
  const limiter = new RateLimiter({ minIntervalMs: 100, burst: 2, now: () => t });
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Delivery failed: the acquired token is returned.
  limiter.refund();
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Refund never raises the bucket above burst capacity.
  limiter.refund();
  limiter.refund();
  limiter.refund();
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Token bucket still refills correctly after a refund cycle.
  t = 1100;
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  // Unlimited limiter ignores refunds.
  const unlimited = new RateLimiter({ minIntervalMs: 0, now: () => 1 });
  unlimited.refund();
  for (let i = 0; i < 5; i += 1) assert.equal(unlimited.tryAcquire(), true);
});

// ---------------------------------------------------------------------------
// sleep
// ---------------------------------------------------------------------------

test('sleep resolves after the requested delay', async () => {
  const started = Date.now();
  await sleep(30);
  assert.ok(Date.now() - started >= 20, 'should not resolve immediately');
  await sleep(0);
  await sleep(-10);
});

test('sleep rejects immediately for an already aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  await assert.rejects(sleep(5000, controller.signal), (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.ok(Date.now() - started < 1000);

  const custom = new AbortController();
  custom.abort('custom-stop');
  let reason;
  await sleep(5000, custom.signal).then(
    () => assert.fail('should have rejected'),
    (r) => {
      reason = r;
    },
  );
  assert.equal(reason, 'custom-stop');
});

test('sleep aborts mid-wait with the abort reason and clears its timer', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(10_000, controller.signal);
  setTimeout(() => controller.abort(), 20);
  let reason;
  await pending.then(
    () => assert.fail('should have rejected'),
    (r) => {
      reason = r;
    },
  );
  assert.equal(reason.name, 'AbortError');
  assert.ok(Date.now() - started < 2000, 'abort should reject long before the 10s timer');

  const custom = new AbortController();
  const pendingCustom = sleep(10_000, custom.signal);
  setTimeout(() => custom.abort(new Error('stop-now')), 10);
  await assert.rejects(pendingCustom, /stop-now/);
});

test('sleep removes its abort listener after a normal resolve', async () => {
  const controller = new AbortController();
  await sleep(5, controller.signal);
  // Aborting after resolution must not throw or reject anything.
  controller.abort();
  await sleep(5);
  assert.equal(controller.signal.aborted, true);
});
