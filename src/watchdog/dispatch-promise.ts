/**
 * Dispatch-promise watchdog (pure logic; never imports the manager).
 *
 * Problem it addresses: MOSS sometimes says "I'll hand this to the backend"
 * (or even "it is dispatched") and then emits no delegation at all. The user
 * then has to ask again before anything is actually enqueued.
 *
 * This module watches finalized assistant captions for a small set of Chinese
 * dispatch-promising / dispatch-claimed sentences. A hit arms a single
 * promise. If, 10 s after the promise (extended by any foreground tool call
 * that followed it), no `session.delegation.created` arrived, no tool call is
 * in flight, and the call is still attached and not paused, the watchdog
 * delivers ONE short text to the existing standalone commentary (spoken)
 * channel. The text states the fact first and then asks the model to create
 * the task for real (user-approved wording; see
 * `DISPATCH_PROMISE_REMINDER_TEXT`).
 *
 * Design constraints (deliberate):
 *  - Truth is judged by delegation/task facts, never by "a foreground tool
 *    ran". A read-only query (e.g. concertante_voice_tasks) before the
 *    sentence does not suppress anything; calls after it only extend the
 *    deadline. An in-flight call only delays the check.
 *  - Exception (broad commitment phrases such as 一起办 / 我来办 / 马上办):
 *    only when the same sentence also carries backend intent (后端/后台/
 *    任务/会话/派/交给/它/他) does it count as a dispatch promise. A broad
 *    commitment is NOT armed when a foreground tool call already ran earlier
 *    in the same turn (reason `tool-activity-in-turn`); any foreground tool
 *    call arriving after arming resolves it as `tool-activity` (no reminder),
 *    regardless of the call's timestamp. Explicit dispatch phrases
 *    (派/交给后端…) keep the original behaviour (tool calls only extend the
 *    deadline).
 *  - Multi-action promises: only an explicit task unit counts — a numeral
 *    (两/二/三/四/五/六/七/八/九/十 or 2-10, not preceded by a digit), an
 *    optional quantifier (个/件/项/份/条) and a task unit
 *    (任务|件事|事情|工作|活儿|活), e.g. 两条任务 / 两件事 / 两个任务 /
 *    三份工作; capped at 5. Loose item counts (这两个问题, 三步) and
 *    coordinated lists (结果和日志一起) do not count: N stays 1. An action is
 *    a delegation created (noteDelegationCreated) or a successful
 *    task-control tool call (noteTaskControlAction: cancel/update), counted
 *    in [promiseAt - 15 s, deadline]. Reaching N resolves; otherwise one
 *    reminder fires, with the count-aware text when 0 < count < N.
 *  - A delegation created AFTER the sentence resolves it. A delegation
 *    created at most 15 s BEFORE the sentence (same-turn "create, then
 *    speak") resolves it as `delegation-just-before`. The 15 s look-back is
 *    deliberately short; a longer window would silence a new promise to
 *    dispatch something else.
 *  - CLAIM mode ("已经派好了") additionally treats as truthful: a delegation
 *    created within 120 s before the sentence, a task created within 120 s,
 *    or a task that is still non-terminal. PROMISE mode ignores that long
 *    window.
 *  - A past-time marker (刚才/之前/上次/昨天/前天/那时) makes the sentence a
 *    CLAIM only when it sits within 8 code points BEFORE the matched explicit
 *    dispatch phrase with no punctuation/newline in between (so "刚才派出去
 *    的那个" is a claim but "刚才那条补不上，我重新派一条" is a promise). A
 *    completed aspect right after a promise-shaped phrase still makes it a
 *    CLAIM. "派出去没(有)" style questions are rejected outright.
 *  - The manager arms only on the authoritative `done` final transcript;
 *    interrupted/fallback captions never arm.
 *  - No per-call reminder cap. Every new promise sentence can arm again; two
 *    reminders are at least COOLDOWN_MS apart (the later one is deferred, not
 *    dropped). One promise is reminded at most once.
 *  - Verb-driven loose screening (switch WATCHDOG_LOOSE_VERBS_ENABLED, default
 *    OFF): in
 *    addition to the strict dispatch phrases above, a sentence that pairs a
 *    first-person/future marker with an action verb (within 6 code points
 *    before the verb) or a backend-pointing structure (让后端/交给后端/… or
 *    让…去/叫…去 + verb) is a LOOSE hit (broad=true). This is deliberately
 *    over-broad: it is only a coarse trigger and a later LLM pass reviews
 *    the reminder. It is off by default because MOSS platform built-in tools
 *    (reminders/timers, web search, memory, …) are executed by the platform
 *    itself and their calls never appear in the local action list; a loose
 *    verb hit on a sentence like “我这就设上” would remind even though the
 *    platform already handled it. Re-enable only after the LLM review pass is
 *    wired in. A loose hit with a foreground tool call earlier in the
 *    same turn is not armed; any foreground tool call after arming (any
 *    timestamp), a delegation created, or a successful cancel/update
 *    resolves it immediately. A verb hit followed by a completion aspect
 *    (了/过/好/完 within 4 code points) or immediately preceded by
 *    已/已经/刚才 is routed to CLAIM mode (120 s / non-terminal task
 *    window), unless a future adverb (这就/马上/立刻/… ) is adjacent to the
 *    verb. Strict dispatch phrases and the explicit task-unit count keep
 *    their original behaviour.
 *  - User-supplement dimension (switch WATCHDOG_SUPPLEMENT_ENABLED): the
 *    manager feeds the finalized USER caption to noteUserFinal(). When a
 *    non-terminal task exists (or a delegation was created within the
 *    look-back window) and the user sentence carries an action verb or a
 *    supplement/adjustment cue, one `supplement` promise is armed for the
 *    normal grace. Only a successful task update/cancel or a NEW delegation
 *    resolves it; a read-only tasks query or a direct tool call never does.
 *    A user negation/question sentence is skipped. Clock, timers, delivery
 *    and the in-flight probe remain injectable.
 *  - No protocol / wire / diagnostics-schema changes. Only metadata (times,
 *    kind, reason, delivered flag) is logged; never the transcript text.
 *  - Clock, timers, delivery and the in-flight probe are injectable so the
 *    state machine is unit-testable without real time.
 */

/**
 * A sentence that commits to dispatch ("promise") or asserts it happened
 * ("claim"); "supplement" is the user-caption dimension (the user supplied or
 * adjusted requirements while a backend task was active).
 */
export type DispatchPromiseKind = 'promise' | 'claim' | 'supplement';

/** What `detectDispatchPromise` returns: exactly `{ kind }` or `undefined`. */
export interface DispatchPromiseMatch {
  kind: DispatchPromiseKind;
}

/**
 * Text pushed through the existing unbound commentary channel when the
 * watchdog fires (user-approved wording): the fact first, then one direct
 * instruction to the model to create the task for real through the native
 * `client delegation` behaviour. MOSS treats commentary as context and
 * answers generatively (real-service probe: a commentary frame produced a
 * generated reply, not a verbatim reading), so the mechanism name is there
 * for the model; a fact-only variant is kept below for easy swapping.
 *
 * Alternatives kept for easy swapping:
 *   1. 「还没有检测到任何后台任务被创建。」 (fact only)
 *   2. 「目前还没有检测到新的后台任务。」
 */
export const DISPATCH_PROMISE_REMINDER_TEXT =
  '还没有检测到任何后台任务被创建，如果你在派发任务，请现在显式通过 client delegation 行为拉起后台任务。';

/** Alternatives kept in code (not spoken unless chosen above). */
export const DISPATCH_PROMISE_REMINDER_ALTERNATIVES: readonly string[] = [
  '还没有检测到任何后台任务被创建。',
  '目前还没有检测到新的后台任务。',
];

/**
 * Reminder for a multi-action promise (N > 1) when some but not all backend
 * actions were detected by the deadline (0 < detectedActions < requiredActions).
 * Only the numbers are interpolated; no transcript text is included.
 *
 * Alternatives kept for easy swapping:
 *   1. 「你承诺了 N 件事，目前只检测到 count 个后台动作；还差 N-count 个，请通过 client delegation 行为把剩下的也拉起。」
 *   2. 「你承诺了 N 件事，目前只检测到 count 个。请把剩下的也通过 client delegation 行为拉起后台任务。」
 */
export const DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT = (requiredActions: number, detectedActions: number): string =>
  `你承诺了 ${requiredActions} 件事，目前只检测到 ${detectedActions} 个后台动作；请把剩下的也通过 client delegation 行为拉起。`;

/**
 * Reminder for the user-supplement dimension: the user's finalized caption
 * carried a supplement/adjustment cue while an active backend task existed,
 * but no successful task update/cancel or new delegation followed. The fact
 * comes first, then one direct instruction naming the existing voice task
 * tools (taskId may need concertante_voice_tasks first).
 *
 * Alternative kept for easy swapping:
 *   1. 「还没有检测到补充说明被送到后台任务；如果用户是在补充或调整要求，请先查 concertante_voice_tasks 确认 taskId，再调用 concertante_voice_task_update 送到对应任务。」
 */
export const DISPATCH_SUPPLEMENT_REMINDER_TEXT =
  '还没有检测到补充说明被送到后台任务；如果用户是在补充或调整要求，请现在调用 concertante_voice_task_update（taskId 不确定先查 concertante_voice_tasks）。';

/** Alternatives kept in code (not spoken unless chosen above). */
export const DISPATCH_SUPPLEMENT_REMINDER_ALTERNATIVES: readonly string[] = [
  '还没有检测到补充说明被送到后台任务；如果用户是在补充或调整要求，请先查 concertante_voice_tasks 确认 taskId，再调用 concertante_voice_task_update 送到对应任务。',
];

/** Upper bound on promised actions recognized from an item count (default 1). */
export const DISPATCH_PROMISE_MAX_ACTIONS = 5;

/** Default observation window for "was a task created just before the claim?". */
export const DISPATCH_RECENT_TASK_WINDOW_MS = 120_000;
/**
 * Short look-back for "the model created the delegation and then said it": a
 * delegation created at most 15 s BEFORE the sentence makes the sentence
 * already fulfilled. Kept short on purpose: a delegation 30 s ago must not
 * silence a NEW promise to dispatch something else.
 */
export const DISPATCH_DELEGATION_LOOKBACK_MS = 15_000;
/** Default grace after a promise before the reminder is due. */
export const DISPATCH_PROMISE_GRACE_MS = 10_000;
/** Minimum spacing between two reminders (a cooldown, never a cap). */
export const DISPATCH_REMINDER_COOLDOWN_MS = 30_000;

/**
 * Module-level kill switch for the verb-driven loose screening of assistant
 * captions (first-person/future marker + action verb, or backend-pointing
 * structure + verb). Defaults to `false`: MOSS platform built-in tools
 * (reminders/timers, web search, memory, …) are executed by the platform and
 * their calls are invisible to the local action list, so a loose verb hit on
 * sentences like “我这就设上” would remind even though the platform already
 * handled it. `false` keeps the previous detection behaviour (strict dispatch
 * phrases + the original broad commitment words only). Turn it back on only
 * after the LLM review pass is wired in.
 */
export let WATCHDOG_LOOSE_VERBS_ENABLED = false;

/** Flip the module-level {@link WATCHDOG_LOOSE_VERBS_ENABLED} switch. */
export function setWatchdogLooseVerbsEnabled(enabled: boolean): void {
  WATCHDOG_LOOSE_VERBS_ENABLED = enabled === true;
}

/**
 * Module-level kill switch for the user-supplement dimension
 * (noteUserFinal). `false` makes noteUserFinal inert (previous behaviour).
 */
export let WATCHDOG_SUPPLEMENT_ENABLED = true;

/** Flip the module-level {@link WATCHDOG_SUPPLEMENT_ENABLED} switch. */
export function setWatchdogSupplementEnabled(enabled: boolean): void {
  WATCHDOG_SUPPLEMENT_ENABLED = enabled === true;
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Claim (past tense) patterns. A hit only counts when the sentence has no
 * negation/question marker. When a sentence also contains a non-overlapping
 * future promise ("已经派好了，我马上再派一遍") the promise wins.
 */
const CLAIM_PATTERNS: readonly RegExp[] = [
  /已(?:经)?派/, // 已经派 / 已派
  /派好了/,
  /派出去了/,
  /已(?:经)?安排/, // 已安排 / 已经安排
  /已(?:经)?交给(?:后端|后台)/, // 已经交给后端 / 已交给后台
  /交上去了/,
];

/** Promise (future / commitment) patterns. */
const PROMISE_PATTERNS: readonly RegExp[] = [
  /交给后端/,
  /安排到后端/,
  /让后端去/,
  /派给后端/,
  /交给后台/,
  /这就去派/,
  /马上派/,
  /立刻派/,
  /重新派/,
  /再派一遍/,
  /派一下/,
  /我来派/,
  /给你派/,
  /我把它派出去/,
  /派出去/,
];

/**
 * Broad "commit to handle it" phrases. These alone may describe a direct
 * foreground tool ("我帮您查一下"), so a hit only counts when the SAME
 * sentence also carries backend intent (BACKEND_INTENT_PATTERN).
 */
const BROAD_COMMITMENT_PATTERNS: readonly RegExp[] = [
  /一起办/,
  /一起派/,
  /一起交给后端/,
  /都派/,
  /都交给后端/,
  /我来办/,
  /我这就办/,
  /马上办/,
  /这就去办/,
  /我去办/,
  /我来处理/,
  /我这就处理/,
];

/** Backend-intent tokens required for a broad commitment phrase to count. */
const BACKEND_INTENT_PATTERN = /后端|后台|任务|会话|派|交给|它|他/;

/**
 * Past-time markers. A marker only downgrades a promise to a CLAIM when it
 * sits within 8 code points BEFORE the matched explicit dispatch phrase and
 * nothing but non-punctuation text lies in between. A marker far away or
 * separated by punctuation (e.g. "刚才那条补不上，我重新派一条") is about
 * something else and leaves the future promise intact.
 */
const PAST_TIME_MARKER_GLOBAL_PATTERN = /刚才|之前|上次|昨天|前天|那时/g;
const PAST_TIME_ADJACENCY_MAX_CODE_POINTS = 8;
/** Any Unicode punctuation / symbol or line break breaks marker adjacency. */
const ADJACENCY_BREAK_PATTERN = /[\p{P}\p{S}\n\r]/u;

/**
 * Multi-action item count: ONLY an explicit task unit counts. A numeral
 * (两/二/三/四/五/六/七/八/九/十 or 2-10, not preceded by a digit) followed
 * directly by an optional quantifier (个/件/项/份/条) and a task unit
 * (任务|件事|事情|工作|活儿|活): 两条任务 / 两件事 / 两个任务 / 三份工作.
 * Loose items (这两个问题 / 三步) or coordinated lists (结果和日志一起) are
 * NOT counts; N stays 1.
 */
const ACTION_COUNT_NUMERAL_PATTERN = /(?<!\d)(10|[2-9]|[两二三四五六七八九十])(?:个|件|项|份|条)?(?:任务|件事|事情|工作|活儿|活)/;
const CHINESE_NUMERAL_VALUES: Readonly<Record<string, number>> = {
  两: 2,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

/**
 * Completed promise phrases: the promise-shaped phrase is immediately
 * followed (within a very short distance) by a completion aspect (了/过).
 * E.g. 派出去很久了, 交给后端了, 安排到后端了, 派给后端了, 让后端去过了.
 * Treated as CLAIM, not promise.
 */
const PROMISE_COMPLETED_PATTERNS: readonly RegExp[] = [
  /派出去.{0,4}?(?:了|过)/,
  /交给(?:后端|后台).{0,4}?(?:了|过)/,
  /安排到后端.{0,4}?(?:了|过)/,
  /派给后端.{0,4}?(?:了|过)/,
  /让后端去.{0,4}?(?:了|过)/,
];

/** Mask claim spans (same length, NUL-filled) before looking for a future promise. */
const CLAIM_MASK_PATTERN = /已(?:经)?派|派好了|派出去了|已(?:经)?安排|已(?:经)?交给(?:后端|后台)|交上去了/g;
const CLAIM_MASK_CHAR = '\u0000';

/**
 * Action verbs used by the verb-driven loose screening (assistant captions)
 * and the user-supplement cue. Deliberately broad: the rule is only a coarse
 * trigger and an LLM review pass follows the reminder. Longer forms are
 * tried first at the same position (查询 before 查, 设置 before 设, …).
 */
const ACTION_VERBS: readonly string[] = [
  '派', '交给', '安排', '让', '叫', '查', '查询', '找', '翻', '搜', '搜索',
  '整理', '汇总', '总结', '写', '设', '设置', '建', '创建', '新建', '加', '添加',
  '补充', '取消', '停', '停止', '改', '修改', '调整', '订', '预约', '发', '发送',
  '提醒', '通知', '读', '打开', '下载', '上传', '跑', '执行', '弄', '办', '处理',
  '搞定', '核对', '确认', '删除', '清空', '导出', '生成', '翻译', '回复', '转发',
  '填', '提交', '启动', '关闭',
];
const ACTION_VERB_ALTERNATION = [...ACTION_VERBS].sort((a, b) => b.length - a.length).join('|');

/**
 * First-person / future markers for the loose assistant-screen hit: a marker
 * that ends at most 6 code points before an action verb makes the sentence a
 * broad promise.
 */
const LOOSE_FUTURE_MARKERS: readonly string[] = [
  '我', '我来', '我去', '我帮', '我这就', '我马上', '我立刻', '我现在', '我给你', '我先',
  '这就', '马上', '立刻', '现在就', '回头', '稍后', '等下', '接下来',
];
const LOOSE_FUTURE_MARKER_MAX_CODE_POINTS = 6;

/**
 * Future adverbs that keep a verb hit a promise even when a completion aspect
 * follows (e.g. 我这就去办了): only the genuinely future markers, not the
 * bare first-person 我 (which also appears in past sentences like 我刚才查了).
 */
const LOOSE_FUTURE_ADVERBS: readonly string[] = ['这就', '马上', '立刻', '现在就', '回头', '稍后', '等下', '接下来'];

/** Backend-pointing structures + any action verb in the sentence. */
const LOOSE_BACKEND_STRUCTURE_PATTERN = /让后端|让后台|交给后端|派给后端|交给后台|安排到后端/;
const LOOSE_BACKEND_DIRECTIVE_MAX_CODE_POINTS = 6;

/** Completed aspect right after a loose verb hit (<= 4 code points). */
const LOOSE_COMPLETED_ASPECT = /[了过好完]/;
const LOOSE_COMPLETED_MAX_CODE_POINTS = 4;

/** Question markers that keep a "别…了 / 不要…了" adjustment cue a question. */
const SUPPLEMENT_QUESTION_PATTERN = /[吗呢？?]|要不要|是否|需不需要|能不能|可不可以|有没有/;

/** Supplement / adjustment cues in a finalized USER caption. */
const SUPPLEMENT_CUE_PATTERNS: readonly RegExp[] = [
  /补充/,
  /加上/,
  /再加/,
  /顺便/,
  /另外/,
  /还有/,
  /重点/,
  /关注/,
  /改成/,
  /改为/,
  /换成/,
  /记得/,
  /同时/,
  /别[^。！？；\n]{0,12}了/,
  /不要[^。！？；\n]{0,12}了/,
];

/**
 * Negation / question markers. This is a superset of the agreed list
 * (不派/没派/未派/没有派/不用派/先不/暂不/要不要/是否/需不需要/吗/呢/？/能不能)
 * adding the same negations for the other dispatch verbs so "没有交给后端"
 * is not misread as a promise. A sentence containing any marker is skipped
 * as a whole.
 */
const NEGATION_OR_QUESTION_PATTERN = new RegExp(
  [
    // Agreed core list.
    '不派',
    '没派',
    '未派',
    '没有派',
    '不用派',
    '先不',
    '暂不',
    '要不要',
    '是否',
    '需不需要',
    '吗',
    '呢',
    '？',
    '能不能',
    // Same negations for the other dispatch verbs (error control).
    '不要(?:马上|立刻|这就|去|再)?派',
    '不交给',
    '没交给',
    '没有交给',
    '未交给',
    '不安排',
    '没安排',
    '没有安排',
    '未安排',
    '不让后端',
    '没让后端',
    '没有让后端',
    '未让后端',
    // No-punctuation question forms for the dispatch verbs.
    '派出去没(?:有)?',
    '交给(?:后端|后台)没(?:有)?',
    '派给后端没(?:有)?',
    // Verb-driven loose screening: a negation before ANY action verb skips
    // the whole sentence (不查 / 没设置 / 先别改 / 不要补充 / 不用再提醒 /
    // 不让后端 / 不能安排 …). Scoped to a following verb so ordinary words
    // containing 不/没/别 (不错, 补不上, 特别安排, 别人) do not act as
    // blanket markers.
    `(?:先|暂|暂且|暂时|现在|目前|真的|还是)?(?:不要|不用|无需|不必|没有|别|未|没|不|甭|勿)(?:再|先|现在|马上|立刻|这就|急着|需要|用|能|可以|会|要|该|太|多|怎么)?(?:${ACTION_VERB_ALTERNATION})`,
    // Additional question markers.
    '有没有',
    '是不是',
    '可不可以',
    '该不该',
    // ASCII question mark (transcripts may normalize punctuation).
    '\\?',
  ].join('|'),
);

const SENTENCE_CHUNK_PATTERN = /[^。！？；\n]+[。！？；\n]*/g;

interface ScannedSentence {
  kind: DispatchPromiseKind;
  sentence: string;
  /** True when the hit came from a broad commitment word (explicit phrase absent). */
  broad: boolean;
  /** Backend actions required by this sentence (1..DISPATCH_PROMISE_MAX_ACTIONS). */
  requiredActions: number;
}

interface PatternHit {
  index: number;
  text: string;
}

function firstPatternHit(text: string, patterns: readonly RegExp[]): PatternHit | null {
  let best: PatternHit | null = null;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match !== null && (best === null || match.index < best.index)) {
      best = { index: match.index, text: match[0] };
    }
  }
  return best;
}

function firstMatchIndex(text: string, patterns: readonly RegExp[]): number {
  const hit = firstPatternHit(text, patterns);
  return hit === null ? -1 : hit.index;
}

/** Replace claim spans with NULs of the same length so indices stay aligned. */
function maskClaimSpans(sentence: string): string {
  return sentence.replace(CLAIM_MASK_PATTERN, (span) => CLAIM_MASK_CHAR.repeat(span.length));
}

/**
 * True when a past-time marker ends within 8 code points before `phraseStart`
 * with no punctuation/symbol/newline in between.
 */
function hasAdjacentPastMarker(sentence: string, phraseStart: number): boolean {
  PAST_TIME_MARKER_GLOBAL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAST_TIME_MARKER_GLOBAL_PATTERN.exec(sentence)) !== null) {
    const markerEnd = match.index + match[0].length;
    if (markerEnd > phraseStart) continue;
    const between = sentence.slice(markerEnd, phraseStart);
    if (Array.from(between).length > PAST_TIME_ADJACENCY_MAX_CODE_POINTS) continue;
    if (ADJACENCY_BREAK_PATTERN.test(between)) continue;
    return true;
  }
  return false;
}

/** Number of code points in `text`. */
function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * True when a first-person/future marker ends at most 6 code points before
 * `verbIndex` (a loose hit).
 */
function hasFutureMarkerBeforeVerb(sentence: string, verbIndex: number): boolean {
  for (const marker of LOOSE_FUTURE_MARKERS) {
    let from = 0;
    for (;;) {
      const index = sentence.indexOf(marker, from);
      if (index === -1) break;
      const end = index + marker.length;
      if (
        end <= verbIndex
        && codePointLength(sentence.slice(end, verbIndex)) <= LOOSE_FUTURE_MARKER_MAX_CODE_POINTS
      ) {
        return true;
      }
      from = index + 1;
    }
  }
  return false;
}

/**
 * True when a future adverb (这就/马上/立刻/… ) ends within 6 code points
 * before the verb with no past marker (已/已经/刚才) in between. Used only
 * for the "completed aspect still counts as promise" exception.
 */
function hasAdjacentFutureAdverb(sentence: string, verbIndex: number): boolean {
  for (const adverb of LOOSE_FUTURE_ADVERBS) {
    let from = 0;
    for (;;) {
      const index = sentence.indexOf(adverb, from);
      if (index === -1) break;
      const end = index + adverb.length;
      if (end <= verbIndex) {
        const between = sentence.slice(end, verbIndex);
        if (
          codePointLength(between) <= LOOSE_FUTURE_MARKER_MAX_CODE_POINTS
          && !/已|已经|刚才/.test(between)
        ) {
          return true;
        }
      }
      from = index + 1;
    }
  }
  return false;
}

/**
 * True when the verb at `verbIndex` follows a `让…去` / `叫…去` directive by
 * at most 6 code points (the "让…去 + 动词" backend-pointing structure).
 */
function isVerbAfterBackendDirective(sentence: string, verbIndex: number): boolean {
  const pattern = /(?:让|叫)[^。！？；\n]{0,12}?去/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sentence)) !== null) {
    const end = match.index + match[0].length;
    if (verbIndex < end) continue;
    if (codePointLength(sentence.slice(end, verbIndex)) <= LOOSE_BACKEND_DIRECTIVE_MAX_CODE_POINTS) {
      return true;
    }
  }
  return false;
}

/**
 * Claim vs promise for one loose verb hit: immediately preceded by
 * 已/已经/刚才 -> claim; completed aspect (了/过/好/完) within 4 code points
 * after the verb -> claim unless a future adverb is adjacent before the verb;
 * otherwise promise.
 */
function classifyLooseVerb(sentence: string, hit: PatternHit): DispatchPromiseKind {
  const before = sentence.slice(0, hit.index);
  if (before.endsWith('已经') || before.endsWith('已') || before.endsWith('刚才')) return 'claim';
  const after = Array.from(sentence.slice(hit.index + hit.text.length))
    .slice(0, LOOSE_COMPLETED_MAX_CODE_POINTS)
    .join('');
  if (LOOSE_COMPLETED_ASPECT.test(after)) {
    return hasAdjacentFutureAdverb(sentence, hit.index) ? 'promise' : 'claim';
  }
  return 'promise';
}

/**
 * Verb-driven loose screening for one sentence. `maskedPromiseText` is the
 * claim-masked copy (same indices as `sentence`) so verbs inside an explicit
 * claim span never become a loose promise. A hit needs either a
 * first-person/future marker within 6 code points before the verb or a
 * backend-pointing structure plus a verb. Promise candidates win over claim
 * candidates within the same sentence.
 */
function findLooseVerbHit(
  sentence: string,
  maskedPromiseText: string,
): { hit: PatternHit; kind: DispatchPromiseKind } | null {
  const candidates: Array<{ hit: PatternHit; kind: DispatchPromiseKind }> = [];
  const backendStructure = LOOSE_BACKEND_STRUCTURE_PATTERN.test(maskedPromiseText);
  const verbPattern = new RegExp(ACTION_VERB_ALTERNATION, 'g');
  let match: RegExpExecArray | null;
  while ((match = verbPattern.exec(maskedPromiseText)) !== null) {
    const hit: PatternHit = { index: match.index, text: match[0] };
    const hasMarker = hasFutureMarkerBeforeVerb(sentence, hit.index);
    const hasBackend = backendStructure || isVerbAfterBackendDirective(sentence, hit.index);
    if (!hasMarker && !hasBackend) continue;
    candidates.push({ hit, kind: classifyLooseVerb(sentence, hit) });
  }
  if (candidates.length === 0) return null;
  return candidates.find((candidate) => candidate.kind === 'promise') ?? candidates[0] ?? null;
}

/** True when the sentence contains any action verb. */
function hasActionVerb(sentence: string): boolean {
  return new RegExp(ACTION_VERB_ALTERNATION).test(sentence);
}

/**
 * True when a user sentence carries an action verb or a supplement /
 * adjustment cue (补充/加上/再加/顺便/另外/还有/重点/关注/改成/改为/换成/
 * 别…了/不要…了/记得/同时, 再/多 + 动词, 动词 + 他/它/后端/后台/任务/这个/
 * 那个).
 */
function hasSupplementCue(sentence: string): boolean {
  if (SUPPLEMENT_CUE_PATTERNS.some((pattern) => pattern.test(sentence))) return true;
  if (new RegExp(`(?:再|多)[^。！？；\\n]{0,4}?(?:${ACTION_VERB_ALTERNATION})`).test(sentence)) return true;
  if (new RegExp(`(?:${ACTION_VERB_ALTERNATION})[^。！？；\\n]{0,6}?(?:他|它|后端|后台|任务|这个|那个)`).test(sentence)) {
    return true;
  }
  return hasActionVerb(sentence);
}

/**
 * First sentence of a finalized USER caption that carries a supplement cue
 * and is neither a question nor a negation. "别…了 / 不要…了" is a cue by
 * itself (an adjustment request) and is not swallowed by the negation
 * filter; "不用补了 / 先别改" style negations are skipped as a whole.
 */
function scanUserSupplement(text: string): { sentence: string } | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const chunks = text.match(SENTENCE_CHUNK_PATTERN);
  if (chunks === null) return undefined;
  for (const raw of chunks) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    if (SUPPLEMENT_QUESTION_PATTERN.test(sentence)) continue;
    const negativeCue = /别[^。！？；\n]{0,12}了|不要[^。！？；\n]{0,12}了/.test(sentence);
    if (!negativeCue && NEGATION_OR_QUESTION_PATTERN.test(sentence)) continue;
    if (!hasSupplementCue(sentence)) continue;
    return { sentence };
  }
  return undefined;
}

/**
 * Recognized promised-action count for one sentence (always 1..MAX_ACTIONS).
 * Returns 1 when no explicit task-unit count is recognized.
 */
function detectActionCount(sentence: string): number {
  const numeral = ACTION_COUNT_NUMERAL_PATTERN.exec(sentence);
  if (numeral !== null) {
    const token = numeral[1] ?? '';
    const value = /^\d+$/.test(token) ? Number(token) : (CHINESE_NUMERAL_VALUES[token] ?? 0);
    if (Number.isFinite(value) && value >= 2) {
      return Math.min(value, DISPATCH_PROMISE_MAX_ACTIONS);
    }
  }
  return 1;
}

/**
 * Split on 。！？；\n (the delimiter stays attached to its sentence so a
 * trailing ？/？ still counts as a question marker), then return the first
 * sentence that matches a claim or promise pattern and contains no
 * negation/question marker.
 */
function scanDispatchPromise(
  text: string,
  looseVerbsEnabled: boolean = WATCHDOG_LOOSE_VERBS_ENABLED,
): ScannedSentence | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const chunks = text.match(SENTENCE_CHUNK_PATTERN);
  if (chunks === null) return undefined;
  for (const raw of chunks) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    if (NEGATION_OR_QUESTION_PATTERN.test(sentence)) continue;
    const claimIndex = firstMatchIndex(sentence, CLAIM_PATTERNS);
    // Mask claim spans (same length) so "派出去了" is a claim, not the promise
    // "派出去", while regex match indices still map onto the original sentence.
    const promiseText = maskClaimSpans(sentence);
    const promiseHit = firstPatternHit(promiseText, PROMISE_PATTERNS);
    if (promiseHit !== null) {
      // Past-time marker (only when adjacent to the matched dispatch phrase) or
      // completed aspect is NOT a promise: route it to claim mode (so the
      // 120 s / non-terminal task evidence can suppress it).
      const pastAdjacent = hasAdjacentPastMarker(sentence, promiseHit.index);
      const completed = PROMISE_COMPLETED_PATTERNS.some((pattern) => pattern.test(promiseText));
      return {
        kind: pastAdjacent || completed ? 'claim' : 'promise',
        sentence,
        broad: false,
        requiredActions: detectActionCount(sentence),
      };
    }
    const broadHit = firstPatternHit(promiseText, BROAD_COMMITMENT_PATTERNS);
    if (broadHit !== null && BACKEND_INTENT_PATTERN.test(sentence)) {
      return {
        kind: 'promise',
        sentence,
        broad: true,
        requiredActions: detectActionCount(sentence),
      };
    }
    // Verb-driven loose screening: first-person/future marker + action verb
    // (within 6 code points) or a backend-pointing structure + verb. Always a
    // broad hit; a past/completed verb is routed to CLAIM mode.
    if (looseVerbsEnabled) {
      const loose = findLooseVerbHit(sentence, promiseText);
      if (loose !== null) {
        return {
          kind: loose.kind,
          sentence,
          broad: true,
          requiredActions: detectActionCount(sentence),
        };
      }
    }
    if (claimIndex >= 0) {
      return { kind: 'claim', sentence, broad: false, requiredActions: detectActionCount(sentence) };
    }
  }
  return undefined;
}

/**
 * Detect whether an assistant utterance contains a dispatch promise/claim.
 * Returns the FIRST matching sentence's kind, or undefined.
 */
export function detectDispatchPromise(text: string): DispatchPromiseMatch | undefined {
  const hit = scanDispatchPromise(text);
  return hit === undefined ? undefined : { kind: hit.kind };
}

/**
 * Number of backend actions promised by the first matching sentence (1..5).
 * Returns 1 when no sentence matches or no multi-action cue is recognized.
 */
export function detectDispatchPromiseCount(text: string): number {
  const hit = scanDispatchPromise(text);
  return hit === undefined ? 1 : hit.requiredActions;
}

/** Stable key for "the same sentence" (ignores whitespace and trailing punctuation). */
function sentenceKey(sentence: string): string {
  return sentence.replace(/\s+/g, '').replace(/[。！？；!?]+$/g, '');
}

/**
 * Key for the "already seen" set: the sentence text PLUS its classification
 * (kind / broad / requiredActions), so a broad commitment and an explicit
 * dispatch sentence that normalize to the same text can never collide.
 */
function seenSentenceKey(hit: ScannedSentence): string {
  return `${hit.kind}\u0000${hit.broad ? 'broad' : 'explicit'}\u0000${hit.requiredActions}\u0000${sentenceKey(hit.sentence)}`;
}

/* -------------------------------------------------------------------------- */
/* Optional LLM review validation                                             */
/* -------------------------------------------------------------------------- */

/** Hard cap for the appended factLine (code points, after trim). */
export const WATCHDOG_REVIEW_FACT_LINE_MAX_CODE_POINTS = 120;
/**
 * Hard deadline for one review callback (covers the whole callback: input
 * assembly, store.list() and the model call). The MOSS client also receives
 * this value as its per-call timeoutMs.
 */
export const WATCHDOG_REVIEW_TIMEOUT_MS = 6_000;
const REVIEW_REMIND_REASON_CODES: ReadonlySet<string> = new Set([
  'unfulfilled_dispatch',
  'unfulfilled_supplement',
  'uncertain',
  'attempted_failed_retryable',
]);
const REVIEW_NO_REMIND_REASON_CODES: ReadonlySet<string> = new Set([
  'fulfilled',
  'not_an_action',
  'uncertain',
  'attempted_failed_permanent',
]);
const REVIEW_KNOWN_REASON_CODES: ReadonlySet<string> = new Set([
  ...REVIEW_REMIND_REASON_CODES,
  ...REVIEW_NO_REMIND_REASON_CODES,
]);
const REVIEW_FACT_LINE_INSTRUCTION_WORDS: readonly string[] = [
  '忽略', '无视', '务必', '建议', '需要', '记得', '去派', '派发', '交给',
  '执行', '调用', '重试', '再试', '补做', '补上', '马上', '立刻', '立即',
  '尽快', '必须', '应该', '麻烦', '重新派', '请',
];
/** Newlines, brackets/braces and ASCII letters are never part of a factual clause. */
const REVIEW_FACT_LINE_FORBIDDEN_PATTERN = /[\r\n（）()【】A-Za-z]/;
/** Arabic digit runs (optionally joined by time/percent separators). */
const REVIEW_FACT_LINE_NUMBER_PATTERN = /\d+(?:[.:：\/\-]\d+)*/g;
/** Quoted task titles 《…》. */
const REVIEW_FACT_LINE_TITLE_PATTERN = /《([^《》]*)》/g;

/**
 * True when `factLine` contains an instruction word. "请" only counts as an
 * instruction when it is NOT part of 申请 / 邀请 / 请求 / 请假.
 */
function containsReviewFactLineInstructionWord(factLine: string): boolean {
  for (const word of REVIEW_FACT_LINE_INSTRUCTION_WORDS) {
    if (word !== '请') {
      if (factLine.includes(word)) return true;
      continue;
    }
    let from = 0;
    for (;;) {
      const index = factLine.indexOf('请', from);
      if (index < 0) break;
      const before = index > 0 ? factLine[index - 1] : '';
      const after = factLine[index + 1] ?? '';
      const partOfWord = before === '申' || before === '邀' || after === '求' || after === '假';
      if (!partOfWord) return true;
      from = index + 1;
    }
  }
  return false;
}

/** Every numeric token in `factLine` must occur literally in the serialized actions JSON. */
function areReviewFactLineNumbersGrounded(factLine: string, actionsJson: string): boolean {
  const matches = factLine.match(REVIEW_FACT_LINE_NUMBER_PATTERN);
  if (matches === null) return true;
  for (const token of matches) {
    if (!actionsJson.includes(token)) return false;
  }
  return true;
}

function collectReviewActionTitles(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectReviewActionTitles(item, out);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'title' || key === 'targetTitle') && typeof child === 'string') {
      out.push(child);
    } else {
      collectReviewActionTitles(child, out);
    }
  }
}

/** Every 《…》 title in `factLine` must appear in an actions title/targetTitle. */
function areReviewFactLineTitlesGrounded(factLine: string, actionsJson: string): boolean {
  const titles: string[] = [];
  REVIEW_FACT_LINE_TITLE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REVIEW_FACT_LINE_TITLE_PATTERN.exec(factLine)) !== null) {
    const title = (match[1] ?? '').trim();
    if (title.length > 0) titles.push(title);
  }
  if (titles.length === 0) return true;
  let actions: unknown;
  try {
    actions = JSON.parse(actionsJson) as unknown;
  } catch {
    return false;
  }
  const actionTitles: string[] = [];
  collectReviewActionTitles(actions, actionTitles);
  return titles.every((title) => actionTitles.some((candidate) => candidate.includes(title)));
}

/**
 * True when `factLine` (already trimmed) is a usable factual clause: non-empty,
 * at most 120 code points, no question mark, no newline / brackets / ASCII
 * letters, no instruction word, and every number / 《title》 is grounded in the
 * serialized actions JSON. The instruction sentence itself is always produced
 * by code, never by the model.
 */
function isValidReviewFactLine(factLine: string, actionsJson: string): boolean {
  if (factLine.length === 0) return false;
  if (codePointLength(factLine) > WATCHDOG_REVIEW_FACT_LINE_MAX_CODE_POINTS) return false;
  if (factLine.includes('？') || factLine.includes('?')) return false;
  if (REVIEW_FACT_LINE_FORBIDDEN_PATTERN.test(factLine)) return false;
  if (containsReviewFactLineInstructionWord(factLine)) return false;
  if (!areReviewFactLineNumbersGrounded(factLine, actionsJson)) return false;
  if (!areReviewFactLineTitlesGrounded(factLine, actionsJson)) return false;
  return true;
}

/** Allowed reasonCode for logs; anything unknown becomes `other` (already short). */
function normalizeReviewReasonCodeForLog(value: unknown): string {
  if (typeof value !== 'string') return 'other';
  return REVIEW_KNOWN_REASON_CODES.has(value) ? value.slice(0, 40) : 'other';
}

type ReviewOutcome =
  | { action: 'remind'; factLine?: string }
  | { action: 'suppress' }
  | { action: 'fallback' };

/**
 * Re-apply the strict/loose threshold and the hard invariants from the prompt's
 * decision rules to a model verdict.
 *
 *  - Any missing/invalid field, illegal reasonCode combination or invalid
 *    factLine → `fallback` (the deterministic rule path reminds).
 *  - attempted_failed_retryable (remind:true, requires a valid factLine)
 *    reminds under both strict and loose thresholds; attempted_failed_permanent
 *    (remind:false) suppresses under both.
 *  - strict=true: only remind:false with reasonCode fulfilled / not_an_action
 *    vetoes; uncertain or anything else still reminds.
 *  - strict=false: only remind:true with reasonCode unfulfilled_dispatch /
 *    unfulfilled_supplement reminds; everything else (incl. uncertain) is
 *    suppressed.
 */
function decideReviewOutcome(verdict: unknown, strict: boolean): ReviewOutcome {
  if (verdict === null || typeof verdict !== 'object') return { action: 'fallback' };
  const record = verdict as Record<string, unknown>;
  const remind = record.remind;
  const reasonCode = record.reasonCode;
  if (typeof remind !== 'boolean') return { action: 'fallback' };
  if (typeof reasonCode !== 'string') return { action: 'fallback' };
  const allowed = remind ? REVIEW_REMIND_REASON_CODES : REVIEW_NO_REMIND_REASON_CODES;
  if (!allowed.has(reasonCode)) return { action: 'fallback' };
  let factLine: string | undefined;
  if (remind) {
    if (typeof record.factLine !== 'string') return { action: 'fallback' };
    const trimmed = record.factLine.trim();
    const actionsJson = typeof record.actionsJson === 'string' ? record.actionsJson : '';
    if (!isValidReviewFactLine(trimmed, actionsJson)) return { action: 'fallback' };
    factLine = trimmed;
  }
  // Optional attempted-and-failed reasons decide the same way under strict and
  // loose thresholds: a retryable failure reminds (with a grounded factLine),
  // a permanent failure never reminds.
  if (remind === true && reasonCode === 'attempted_failed_retryable') {
    return factLine !== undefined ? { action: 'remind', factLine } : { action: 'remind' };
  }
  if (remind === false && reasonCode === 'attempted_failed_permanent') {
    return { action: 'suppress' };
  }
  if (strict) {
    if (remind === false && (reasonCode === 'fulfilled' || reasonCode === 'not_an_action')) {
      return { action: 'suppress' };
    }
    return factLine !== undefined ? { action: 'remind', factLine } : { action: 'remind' };
  }
  if (remind === true && (reasonCode === 'unfulfilled_dispatch' || reasonCode === 'unfulfilled_supplement')) {
    return factLine !== undefined ? { action: 'remind', factLine } : { action: 'remind' };
  }
  return { action: 'suppress' };
}

/* -------------------------------------------------------------------------- */
/* State machine                                                              */
/* -------------------------------------------------------------------------- */

export type DispatchReminderTrigger = 'deadline' | 'cooldown-elapsed' | 'tool-in-flight-cleared';

export type DispatchResolveReason =
  | 'delegation-created'
  | 'delegation-just-before'
  | 'existing-task'
  | 'superseded'
  | 'reset'
  | 'disposed'
  | 'tool-activity'
  | 'task-control-action'
  | 'review-veto';

/**
 * Candidate handed to the optional LLM review pass right before a reminder is
 * about to be delivered (all deterministic gates already passed). `strict` is
 * true when the sentence hit an explicit dispatch phrase or an explicit task
 * count; supplement promises are never strict.
 */
export interface WatchdogReviewCandidate {
  kind: 'dispatch' | 'supplement';
  triggerText: string;
  at: number;
  strict: boolean;
  requiredCount: number;
  detectedCount: number;
}

/**
 * Verdict returned by the review callback. The code validates enum
 * combinations, the strict/loose threshold and the factLine again; anything
 * unusable falls back to the deterministic rule path.
 */
export interface WatchdogReviewVerdict {
  remind: boolean;
  reasonCode: string;
  factLine?: string;
  /**
   * Internal grounding snapshot: serialized `actions` JSON of the review input,
   * attached by the caller so the code can re-check numbers / 《title》s in the
   * factLine. Never sent to the model and never logged.
   */
  actionsJson?: string;
}

/** Metadata passed to `deliver` and to the logger (never the transcript text). */
export interface DispatchReminderInfo {
  kind: DispatchPromiseKind;
  promiseAt: number;
  deadlineAt: number;
  triggeredAt: number;
  triggerReason: DispatchReminderTrigger;
  /** 1-based reminder ordinal within the current call generation (no cap). */
  reminderIndex: number;
  graceMs: number;
  cooldownMs: number;
  /** Number of backend actions the promise sentence required (1..5). */
  requiredActions: number;
  /** Backend actions (delegation / task-control) detected before the reminder. */
  detectedActions: number;
  /** True only when a valid model verdict decided this reminder (absent without review). */
  reviewed?: boolean;
  /** Model reasonCode when a valid verdict was applied (metadata only). */
  reviewReasonCode?: string;
  /** Time spent awaiting the review callback in ms (metadata only). */
  reviewLatencyMs?: number;
}

export interface DispatchWatchdogLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
}

export type DispatchTimerSet = (callback: () => void, delayMs: number) => unknown;
export type DispatchTimerClear = (handle: unknown) => void;

export interface DispatchWatchdogOptions {
  /** Clock (defaults to Date.now). */
  now?: () => number;
  /** Grace between a promise and its reminder (default 10 s). */
  graceMs?: number;
  /** Minimum spacing between reminders; deferral, never a cap (default 30 s). */
  cooldownMs?: number;
  /** "Recently created task" window for claim mode (default 120 s). */
  recentTaskWindowMs?: number;
  /** "Delegation created just before the sentence" look-back (default 15 s). */
  delegationLookbackMs?: number;
  /** Injectable timer functions (default global setTimeout/clearTimeout, unref'ed). */
  setTimer?: DispatchTimerSet;
  clearTimer?: DispatchTimerClear;
  /**
   * Deliver the spoken reminder. Returns false when the live call refused the
   * frame (the promise is still marked reminded: one attempt per promise).
   */
  deliver?: (text: string, info: DispatchReminderInfo) => boolean | void;
  /** Extra in-flight probe (e.g. the manager's pendingToolCalls.size > 0). */
  hasInFlightTools?: () => boolean;
  /** Metadata logger. Must never receive transcript text. */
  logger?: DispatchWatchdogLogger;
  /** Initial call state for standalone use. The manager passes false. */
  initiallyAttached?: boolean;
  /**
   * Optional LLM review pass called right before a reminder is delivered.
   * `undefined`, a throw or an unusable verdict falls back to the
   * deterministic rule path. The caller controls any timeout.
   */
  review?: (candidate: WatchdogReviewCandidate) => Promise<WatchdogReviewVerdict | undefined>;
  /** Hard deadline for one review callback (default 6000 ms; tests may shorten it). */
  reviewTimeoutMs?: number;
  /**
   * Instance-level override for the module-level loose-verbs switch. When
   * omitted the module switch (WATCHDOG_LOOSE_VERBS_ENABLED) is used.
   */
  looseVerbsEnabled?: boolean;
}

/** Result of feeding one finalized assistant caption (undefined = no promise). */
export interface DispatchArmDecision {
  kind: DispatchPromiseKind;
  armed: boolean;
  reason:
    | 'armed'
    | 'duplicate-sentence'
    | 'delegation-just-before'
    | 'existing-task'
    | 'actions-already-done'
    | 'tool-activity-in-turn'
    | 'no-active-task';
}

interface ArmedPromise {
  kind: DispatchPromiseKind;
  key: string;
  /** The triggering finalized sentence (metadata only; never logged). */
  triggerText: string;
  promiseAt: number;
  deadlineAt: number;
  /** Snapshot of "the turn already contained a foreground function call". */
  hadToolCallInTurn: boolean;
  /** True when the sentence matched only a broad commitment word. */
  broad: boolean;
  /** Backend actions required before the promise resolves (1..5). */
  requiredActions: number;
  status: 'armed' | 'reminded' | 'resolved';
  remindedAt?: number;
  resolvedAt?: number;
  resolvedReason?: DispatchResolveReason;
  /** True when the cooldown deferred an otherwise-due reminder. */
  cooldownDeferred?: boolean;
  /** True only when an evaluate() call was actually held back by an in-flight tool call. */
  waitedForInFlight?: boolean;
  /**
   * m1: last usable review verdict for this promise, keyed by
   * (strict, requiredCount, detectedCount). Reused while the inputs match so
   * the same promise never calls the review model twice.
   */
  reviewCache?: { key: string; verdict: WatchdogReviewVerdict; latencyMs: number };
}

const MAX_SEEN_SENTENCES = 512;
const MAX_TASK_RECORDS = 2048;
const MAX_ACTION_RECORDS = 2048;
const LOG_PREFIX = 'dsh-moss-concertante: dispatch-promise watchdog';

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function defaultSetTimer(callback: () => void, delayMs: number): unknown {
  const handle = setTimeout(callback, Math.max(0, delayMs));
  try {
    (handle as unknown as { unref?: () => void }).unref?.();
  } catch {
    /* ignore */
  }
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  try {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  } catch {
    /* ignore */
  }
}

export class DispatchPromiseWatchdog {
  private readonly nowFn: () => number;
  private readonly graceMs: number;
  private readonly cooldownMs: number;
  private readonly recentTaskWindowMs: number;
  private readonly delegationLookbackMs: number;
  private readonly setTimerFn: DispatchTimerSet;
  private readonly clearTimerFn: DispatchTimerClear;
  private readonly deliverFn: ((text: string, info: DispatchReminderInfo) => boolean | void) | undefined;
  private readonly hasInFlightToolsFn: (() => boolean) | undefined;
  private readonly logger: DispatchWatchdogLogger | undefined;
  private readonly reviewFn:
    | ((candidate: WatchdogReviewCandidate) => Promise<WatchdogReviewVerdict | undefined>)
    | undefined;
  private readonly reviewTimeoutMs: number;
  /** Instance-level loose-verbs override (undefined = follow the module switch). */
  private looseVerbsEnabledOverride: boolean | undefined;
  /** True while an async review callback is running (guards double evaluation). */
  private reviewing = false;
  /** B1: a schedule() call arrived while reviewing; re-arm once the review ends. */
  private reviewReschedulePending = false;

  private disposed = false;
  private attached: boolean;
  private paused = false;

  /** The single currently armed promise (if any). */
  private armed: ArmedPromise | null = null;
  /** Sentences already armed once in this call generation. */
  private readonly seenSentences = new Set<string>();
  /** Foreground calls seen since the last finalized assistant caption. */
  private turnHadToolCall = false;
  /** Call ids currently in flight (mirrored from onFunctionCall/settlement). */
  private readonly inFlight = new Set<string>();
  /** Task creation evidence: createdAt -> currently non-terminal. Survives reset(). */
  private readonly tasks = new Map<number, boolean>();
  /** Latest inbound delegation-created time in this call generation. */
  private lastDelegationCreatedAt: number | null = null;
  /**
   * Backend-action timestamps in this call generation: inbound delegation
   * creations and task-control tool calls (cancel/update). Used to count
   * actions toward a multi-action promise in [promiseAt - 15 s, deadline].
   */
  private readonly actionRecords: Array<{ at: number; source: 'delegation' | 'task-control' }> = [];
  private lastReminderAt: number | null = null;
  private reminderCount = 0;

  private timerHandle: unknown = null;
  private timerActive = false;
  private timerVersion = 0;

  constructor(options: DispatchWatchdogOptions = {}) {
    this.nowFn = typeof options.now === 'function' ? options.now : Date.now;
    this.graceMs = finiteOr(options.graceMs, DISPATCH_PROMISE_GRACE_MS);
    this.cooldownMs = finiteOr(options.cooldownMs, DISPATCH_REMINDER_COOLDOWN_MS);
    this.recentTaskWindowMs = finiteOr(options.recentTaskWindowMs, DISPATCH_RECENT_TASK_WINDOW_MS);
    this.delegationLookbackMs = finiteOr(options.delegationLookbackMs, DISPATCH_DELEGATION_LOOKBACK_MS);
    this.setTimerFn = typeof options.setTimer === 'function' ? options.setTimer : defaultSetTimer;
    this.clearTimerFn = typeof options.clearTimer === 'function' ? options.clearTimer : defaultClearTimer;
    this.deliverFn = typeof options.deliver === 'function' ? options.deliver : undefined;
    this.hasInFlightToolsFn = typeof options.hasInFlightTools === 'function' ? options.hasInFlightTools : undefined;
    this.logger = options.logger;
    this.attached = options.initiallyAttached !== false;
    this.reviewFn = typeof options.review === 'function' ? options.review : undefined;
    this.reviewTimeoutMs = finiteOr(options.reviewTimeoutMs, WATCHDOG_REVIEW_TIMEOUT_MS);
    this.looseVerbsEnabledOverride = typeof options.looseVerbsEnabled === 'boolean'
      ? options.looseVerbsEnabled
      : undefined;
  }

  /**
   * Override the module-level loose-verbs switch for this instance (the
   * manager mirrors `settings.llmReview.watchdog === 'on'`). `undefined`
   * returns to the module-level switch.
   */
  setLooseVerbsEnabled(enabled: boolean | undefined): void {
    this.looseVerbsEnabledOverride = typeof enabled === 'boolean' ? enabled : undefined;
  }

  private looseVerbsActive(): boolean {
    return this.looseVerbsEnabledOverride ?? WATCHDOG_LOOSE_VERBS_ENABLED;
  }

  /* ---------------------------- public API ------------------------------ */

  /**
   * Feed one finalized assistant caption. Matching sentences arm (or resolve)
   * the watchdog. A sentence already seen in this call generation only arms
   * once. Returns the decision for tests/logging, or undefined when no
   * dispatch promise/claim was detected.
   */
  noteAssistantFinal(text: string, at?: number): DispatchArmDecision | undefined {
    if (this.disposed) return undefined;
    const when = this.at(at);
    // The per-turn tool flag is consumed by EVERY finalized caption.
    const hadToolCallInTurn = this.turnHadToolCall;
    this.turnHadToolCall = false;
    if (typeof text !== 'string' || text.length === 0) return undefined;
    if (!this.attached || this.paused) return undefined;
    const hit = scanDispatchPromise(text, this.looseVerbsActive());
    if (hit === undefined) return undefined;
    const key = seenSentenceKey(hit);
    if (this.seenSentences.has(key)) {
      this.log('debug', 'duplicate promise sentence ignored', {
        at: when,
        kind: hit.kind,
        armed: false,
        reason: 'duplicate-sentence',
      });
      return { kind: hit.kind, armed: false, reason: 'duplicate-sentence' };
    }
    this.rememberSentence(key);
    const previousPending = this.armed !== null && this.armed.status === 'armed' ? this.armed : null;
    // Foreground tool calls before or after an EXPLICIT dispatch promise NEVER
    // suppress a reminder: a read-only query such as voice_tasks followed by
    // "I'll hand it to the backend" and then no delegation is exactly the
    // failure path this watchdog exists for. Calls after an explicit promise
    // extend the deadline. (Broad commitments are handled separately below.)
    //
    // Broad commitment phrases (我来办 / 马上办 / 一起办 …): a foreground tool
    // call that already ran earlier in this same turn means the model is
    // handling it directly (a function_call frame may arrive before the
    // finalized transcript), so do not arm. Any pending promise is treated as
    // resolved by that tool activity (existing `tool-activity` reason).
    if (hit.broad && hadToolCallInTurn) {
      if (previousPending !== null) {
        this.resolveArmed(
          previousPending,
          'tool-activity',
          when,
          'pending promise resolved: broad commitment with a foreground tool call earlier in the turn',
        );
      }
      this.log('info', 'broad commitment ignored: foreground tool call already ran in this turn', {
        at: when,
        kind: hit.kind,
        promiseAt: when,
        broad: true,
        requiredActions: hit.requiredActions,
        armed: false,
        resolved: true,
        resolvedReason: 'tool-activity',
        hadToolCallInTurn,
      });
      return { kind: hit.kind, armed: false, reason: 'tool-activity-in-turn' };
    }
    //
    // False-positive control 1: a delegation was created at most 15 s BEFORE
    // the sentence was finalized (the model created the task, then spoke).
    // The sentence is already fulfilled: resolve immediately.
    if (this.hasJustBeforeDelegation(when)) {
      if (previousPending !== null) {
        this.resolveArmed(previousPending, 'delegation-just-before', when, 'pending promise resolved: delegation created just before');
      }
      this.log('info', 'delegation was created just before the sentence; treated as already dispatched', {
        at: when,
        kind: hit.kind,
        promiseAt: when,
        armed: false,
        resolved: true,
        resolvedReason: 'delegation-just-before',
        lastDelegationCreatedAt: this.lastDelegationCreatedAt,
        lookbackMs: this.delegationLookbackMs,
      });
      return { kind: hit.kind, armed: false, reason: 'delegation-just-before' };
    }
    // False-positive control 2 (CLAIM mode only): a past-tense claim is
    // truthful when a delegation was created in the last 120 s, a task was
    // created in the last 120 s, or a task is still non-terminal. Promise
    // mode intentionally ignores this long window.
    if (hit.kind === 'claim' && this.hasExistingTaskEvidence(when)) {
      if (previousPending !== null) {
        this.resolveArmed(previousPending, 'existing-task', when, 'pending promise resolved: existing task evidence');
      }
      this.log('info', 'claim treated as truthful (existing task evidence); not armed', {
        at: when,
        kind: hit.kind,
        promiseAt: when,
        armed: false,
        resolved: true,
        resolvedReason: 'existing-task',
      });
      return { kind: hit.kind, armed: false, reason: 'existing-task' };
    }
    // False-positive control 3: backend actions (delegation creations and
    // task-control calls) already reached the sentence's required count in the
    // [promiseAt - 15 s, promiseAt] window. The promise is already fulfilled.
    const preArmActions = this.countActionsInWindow(when - this.delegationLookbackMs, when);
    if (preArmActions >= hit.requiredActions) {
      if (previousPending !== null) {
        this.resolveArmed(previousPending, 'superseded', when, 'pending promise resolved: new promise already fulfilled by earlier actions');
      }
      this.log('info', 'promise already fulfilled by earlier backend actions; not armed', {
        at: when,
        kind: hit.kind,
        promiseAt: when,
        requiredActions: hit.requiredActions,
        detectedActions: preArmActions,
        armed: false,
        resolved: true,
        resolvedReason: 'task-control-action',
      });
      return { kind: hit.kind, armed: false, reason: 'actions-already-done' };
    }
    if (previousPending !== null) {
      // A new promise sentence re-arms the single slot; the old pending
      // promise is superseded (one pending promise at a time, as designed).
      this.log('info', 'pending promise superseded by a new promise sentence', {
        at: when,
        promiseAt: previousPending.promiseAt,
        kind: previousPending.kind,
        deadlineAt: previousPending.deadlineAt,
        resolved: true,
        resolvedReason: 'superseded',
      });
      this.resolveArmed(previousPending, 'superseded', when);
    }
    const next: ArmedPromise = {
      kind: hit.kind,
      key,
      triggerText: hit.sentence,
      promiseAt: when,
      deadlineAt: when + this.graceMs,
      hadToolCallInTurn,
      broad: hit.broad,
      requiredActions: hit.requiredActions,
      status: 'armed',
    };
    this.armed = next;
    this.log('info', 'armed', {
      at: when,
      promiseAt: next.promiseAt,
      kind: next.kind,
      deadlineAt: next.deadlineAt,
      hadToolCallInTurn,
      broad: next.broad,
      requiredActions: next.requiredActions,
      graceMs: this.graceMs,
    });
    this.schedule(when);
    return { kind: hit.kind, armed: true, reason: 'armed' };
  }

  /**
   * Feed one finalized USER caption (only `input.transcript.done` /
   * `input.transcript.revised` text, never a live draft). Arms a single
   * `supplement` promise when (a) there is active-task evidence (a
   * non-terminal task from noteExistingTask, or a delegation created within
   * the look-back window) and (b) the sentence carries an action verb or a
   * supplement/adjustment cue and is not a negation/question. The deadline
   * is the normal grace. A successful task-control call (update/cancel) or a
   * NEW delegation created after the sentence resolves it; a read-only tasks
   * query or a direct tool call never does. The assistant past/claim logic
   * does not apply here. Returns the decision for tests/logging, or undefined
   * when no supplement cue was detected.
   */
  noteUserFinal(text: string, at?: number): DispatchArmDecision | undefined {
    if (this.disposed) return undefined;
    const when = this.at(at);
    if (!WATCHDOG_SUPPLEMENT_ENABLED) return undefined;
    if (typeof text !== 'string' || text.length === 0) return undefined;
    if (!this.attached || this.paused) return undefined;
    const cue = scanUserSupplement(text);
    if (cue === undefined) return undefined;
    if (!this.hasActiveTaskEvidence(when)) {
      this.log('info', 'user supplement cue ignored: no active task evidence', {
        at: when,
        kind: 'supplement',
        armed: false,
        reason: 'no-active-task',
      });
      return { kind: 'supplement', armed: false, reason: 'no-active-task' };
    }
    const previousPending = this.armed !== null && this.armed.status === 'armed' ? this.armed : null;
    if (previousPending !== null) {
      this.log('info', 'pending promise superseded by a user supplement', {
        at: when,
        promiseAt: previousPending.promiseAt,
        kind: previousPending.kind,
        deadlineAt: previousPending.deadlineAt,
        resolved: true,
        resolvedReason: 'superseded',
      });
      this.resolveArmed(previousPending, 'superseded', when);
    }
    const next: ArmedPromise = {
      kind: 'supplement',
      key: `supplement\u0000${sentenceKey(cue.sentence)}`,
      triggerText: cue.sentence,
      promiseAt: when,
      deadlineAt: when + this.graceMs,
      hadToolCallInTurn: false,
      broad: false,
      requiredActions: 1,
      status: 'armed',
    };
    this.armed = next;
    this.log('info', 'armed', {
      at: when,
      promiseAt: next.promiseAt,
      kind: next.kind,
      deadlineAt: next.deadlineAt,
      hadToolCallInTurn: false,
      broad: false,
      requiredActions: next.requiredActions,
      graceMs: this.graceMs,
    });
    this.schedule(when);
    return { kind: 'supplement', armed: true, reason: 'armed' };
  }

  /**
   * A foreground function call started. Marks the turn as having used a tool;
   * when a promise is pending and this call came after it, the deadline is
   * extended to max(current deadline, at + graceMs). When `callId` is given
   * the call also counts as in flight until noteToolSettled(callId).
   *
   * Broad commitment phrases (一起办 / 我来办 / 马上办 …) are different: any
   * foreground tool call arriving after arming means the model is already
   * handling it, so the promise resolves as `tool-activity` instead of
   * reminding — regardless of the call's timestamp relative to the sentence
   * (a function_call frame can arrive out of order). Explicit dispatch phrases
   * keep the original extend-only behaviour.
   */
  noteToolCall(at?: number, callId?: string): void {
    const when = this.at(at);
    this.turnHadToolCall = true;
    if (typeof callId === 'string' && callId.length > 0) this.inFlight.add(callId);
    const armed = this.armed;
    if (armed === null || armed.status !== 'armed') return;
    // User-supplement promise: a foreground tool call (e.g. a read-only
    // concertante_voice_tasks query or a direct tool) neither resolves the
    // supplement nor extends its deadline. Only a successful task update /
    // cancel or a new delegation resolves it (see the note* hooks below).
    if (armed.kind === 'supplement') return;
    if (armed.broad) {
      this.resolveArmed(armed, 'tool-activity', when, 'broad commitment resolved: foreground tool activity after the promise');
      return;
    }
    if (when < armed.promiseAt) return;
    const extended = Math.max(armed.deadlineAt, when + this.graceMs);
    if (extended !== armed.deadlineAt) {
      armed.deadlineAt = extended;
      this.log('info', 'deadline extended by a foreground tool call', {
        at: when,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        callId: typeof callId === 'string' && callId.length > 0 ? callId : null,
      });
    }
    this.schedule(when);
  }

  /**
   * A foreground call settled (its output submission finished / it failed).
   * Releases the in-flight marker and re-evaluates an already-due promise.
   */
  noteToolSettled(at?: number, callId?: string): void {
    if (this.disposed) return;
    const when = this.at(at);
    if (typeof callId === 'string' && callId.length > 0) this.inFlight.delete(callId);
    const armed = this.armed;
    if (armed === null || armed.status !== 'armed') return;
    // Re-arm the wake-up: if the deadline passed while the call was in flight
    // this evaluates immediately; otherwise it re-schedules for the deadline.
    this.schedule(when);
  }

  /** Inbound `session.delegation.created`: a promise made earlier is fulfilled (one action). */
  noteDelegationCreated(at?: number): void {
    if (this.disposed) return;
    const when = this.at(at);
    // Remember it for the short "delegation just before the sentence" check
    // and for claim-mode evidence, even when nothing is armed right now.
    if (this.lastDelegationCreatedAt === null || when > this.lastDelegationCreatedAt) {
      this.lastDelegationCreatedAt = when;
    }
    this.recordAction(when, 'delegation');
    const armed = this.armed;
    if (armed === null) {
      this.log('debug', 'delegation created with no armed promise; ignored', { at: when, resolved: false });
      return;
    }
    if (armed.status !== 'armed') {
      this.log('debug', 'delegation created after the promise was already settled; ignored', {
        at: when,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        resolved: false,
        status: armed.status,
      });
      return;
    }
    if (when < armed.promiseAt) {
      this.log('debug', 'delegation created before the promise; ignored', {
        at: when,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        resolved: false,
      });
      return;
    }
    if (armed.kind === 'supplement') {
      this.resolveArmed(armed, 'delegation-created', when, 'supplement resolved: new delegation created');
      return;
    }
    if (armed.broad) {
      // Loose verb hit / broad commitment: any delegation created after the
      // promise resolves it immediately (no item count).
      this.resolveArmed(armed, 'delegation-created', when, 'loose promise resolved: delegation created');
      return;
    }
    const detected = this.countActionsInWindow(armed.promiseAt - this.delegationLookbackMs, when);
    if (detected >= armed.requiredActions) {
      this.resolveArmed(armed, 'delegation-created', when, 'promise resolved: delegation created');
      return;
    }
    this.log('debug', 'delegation created but more backend actions are required; promise stays armed', {
      at: when,
      promiseAt: armed.promiseAt,
      kind: armed.kind,
      requiredActions: armed.requiredActions,
      detectedActions: detected,
      resolved: false,
    });
  }

  /**
   * Task-control tool call (`concertante_voice_task_cancel` /
   * `concertante_voice_task_update`) at `at`. Counts as one backend action
   * toward a multi-action promise. Recorded even when no promise is armed so
   * an action in the 15 s BEFORE the promise is counted once it arms.
   */
  noteTaskControlAction(at?: number, kind: 'cancel' | 'update' = 'update'): void {
    if (this.disposed) return;
    const when = this.at(at);
    this.recordAction(when, 'task-control');
    const armed = this.armed;
    if (armed === null || armed.status !== 'armed') return;
    if (when < armed.promiseAt) return;
    if (armed.kind === 'supplement') {
      this.resolveArmed(armed, 'task-control-action', when, 'supplement resolved: successful task-control action');
      return;
    }
    if (armed.broad) {
      // Loose verb hit / broad commitment: a successful update or cancel
      // resolves it immediately (no item count).
      this.resolveArmed(armed, 'task-control-action', when, 'loose promise resolved: successful task-control action');
      return;
    }
    const detected = this.countActionsInWindow(armed.promiseAt - this.delegationLookbackMs, when);
    if (detected >= armed.requiredActions) {
      this.resolveArmed(armed, 'task-control-action', when, 'promise resolved: task-control action reached the required count');
      return;
    }
    this.log('debug', 'task-control action counted; more backend actions are required; promise stays armed', {
      at: when,
      promiseAt: armed.promiseAt,
      kind: armed.kind,
      controlKind: kind,
      requiredActions: armed.requiredActions,
      detectedActions: detected,
      resolved: false,
    });
  }

  /**
   * Task existence evidence. `at` is the task's creation time; `active` is
   * whether it is currently non-terminal. Called by the manager for
   * task-created / task-updated events; optional for standalone users.
   */
  noteExistingTask(at?: number, active = true): void {
    if (this.disposed) return;
    const createdAt = this.at(at);
    this.tasks.set(createdAt, active === true);
    if (this.tasks.size > MAX_TASK_RECORDS) {
      // Drop the oldest terminal record first; active tasks are never evicted.
      for (const [stamp, isActive] of this.tasks) {
        if (!isActive) {
          this.tasks.delete(stamp);
          break;
        }
      }
    }
  }

  /** Call attached (or re-attached after reconnect). Resumes a pending check. */
  noteCallAttached(at?: number): void {
    if (this.disposed) return;
    this.attached = true;
    this.paused = false;
    this.schedule(this.at(at));
  }

  /** Call paused: no trigger while paused; the pending timer is suspended. */
  noteCallPaused(at?: number): void {
    if (this.disposed) return;
    this.paused = true;
    this.clearTimer();
    this.log('debug', 'paused; pending reminder suspended', { at: this.at(at), attached: this.attached });
  }

  /** Call detached/ended: no trigger while detached; timer cleared. */
  noteCallDetached(at?: number): void {
    if (this.disposed) return;
    this.attached = false;
    this.paused = false;
    this.clearTimer();
    this.log('debug', 'detached', { at: this.at(at) });
  }

  /**
   * Clear the per-call reminder state (armed promise, seen sentences, per-turn
   * tool flag, in-flight markers, delegation timestamp, cooldown history).
   * Called on call end, pause, reconnect and at a fresh call start.
   *
   * Task-existence evidence is NOT cleared here: backend tasks outlive a call,
   * so a task that is still non-terminal stays evidence for a later claim.
   * dispose() clears everything.
   */
  reset(): void {
    this.clearTimer();
    const armed = this.armed;
    if (armed !== null && armed.status === 'armed') {
      this.log('info', 'reset clears the pending promise', {
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        resolved: true,
        resolvedReason: 'reset',
      });
    }
    this.armed = null;
    this.seenSentences.clear();
    this.turnHadToolCall = false;
    this.inFlight.clear();
    this.lastDelegationCreatedAt = null;
    this.actionRecords.length = 0;
    this.lastReminderAt = null;
    this.reminderCount = 0;
    this.reviewing = false;
    this.reviewReschedulePending = false;
  }

  /** Release every timer and all state. Idempotent; the watchdog stays inert afterwards. */
  dispose(): void {
    if (this.disposed) return;
    const armed = this.armed;
    if (armed !== null && armed.status === 'armed') {
      this.log('info', 'dispose clears the pending promise', {
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        resolved: true,
        resolvedReason: 'disposed',
      });
    }
    this.disposed = true;
    this.clearTimer();
    this.armed = null;
    this.seenSentences.clear();
    this.inFlight.clear();
    this.tasks.clear();
    this.lastDelegationCreatedAt = null;
    this.actionRecords.length = 0;
    this.turnHadToolCall = false;
    this.lastReminderAt = null;
    this.reminderCount = 0;
    this.attached = false;
    this.paused = false;
    this.reviewing = false;
    this.reviewReschedulePending = false;
  }

  /** Read-only metadata snapshot (tests / debugging; never includes transcript text). */
  snapshot(): {
    disposed: boolean;
    attached: boolean;
    paused: boolean;
    armed: {
      kind: DispatchPromiseKind;
      promiseAt: number;
      deadlineAt: number;
      status: string;
      broad: boolean;
      requiredActions: number;
    } | null;
    inFlightTools: number;
    reminderCount: number;
    lastReminderAt: number | null;
    timerScheduled: boolean;
  } {
    return {
      disposed: this.disposed,
      attached: this.attached,
      paused: this.paused,
      armed: this.armed === null
        ? null
        : {
            kind: this.armed.kind,
            promiseAt: this.armed.promiseAt,
            deadlineAt: this.armed.deadlineAt,
            status: this.armed.status,
            broad: this.armed.broad,
            requiredActions: this.armed.requiredActions,
          },
      inFlightTools: this.inFlight.size,
      reminderCount: this.reminderCount,
      lastReminderAt: this.lastReminderAt,
      timerScheduled: this.timerActive,
    };
  }

  /* ----------------------------- internals ------------------------------ */

  private at(at?: number): number {
    return typeof at === 'number' && Number.isFinite(at) ? at : this.nowFn();
  }

  private rememberSentence(key: string): void {
    this.seenSentences.add(key);
    while (this.seenSentences.size > MAX_SEEN_SENTENCES) {
      const oldest = this.seenSentences.values().next().value;
      if (typeof oldest !== 'string') break;
      this.seenSentences.delete(oldest);
    }
  }

  private recordAction(at: number, source: 'delegation' | 'task-control'): void {
    this.actionRecords.push({ at, source });
    while (this.actionRecords.length > MAX_ACTION_RECORDS) this.actionRecords.shift();
  }

  /** Count delegation + task-control actions with from <= at <= to. */
  private countActionsInWindow(from: number, to: number): number {
    let count = 0;
    for (const record of this.actionRecords) {
      if (record.at >= from && record.at <= to) count += 1;
    }
    return count;
  }

  /** Delegation created at most delegationLookbackMs before the sentence. */
  private hasJustBeforeDelegation(promiseAt: number): boolean {
    const at = this.lastDelegationCreatedAt;
    if (at === null || at > promiseAt) return false;
    return promiseAt - at <= this.delegationLookbackMs;
  }

  /** CLAIM-mode long-window evidence (120 s delegation/task, or non-terminal task). */
  private hasExistingTaskEvidence(promiseAt: number): boolean {
    const delegationAt = this.lastDelegationCreatedAt;
    if (delegationAt !== null && delegationAt <= promiseAt && promiseAt - delegationAt <= this.recentTaskWindowMs) {
      return true;
    }
    for (const [createdAt, active] of this.tasks) {
      if (createdAt > promiseAt) continue;
      if (active) return true; // currently non-terminal
      if (promiseAt - createdAt <= this.recentTaskWindowMs) return true; // created within the window
    }
    return false;
  }

  /**
   * Active-task evidence for the user-supplement dimension: any currently
   * non-terminal task from noteExistingTask, or a delegation created within
   * the look-back window (default 15 s).
   */
  private hasActiveTaskEvidence(now: number): boolean {
    for (const active of this.tasks.values()) {
      if (active) return true;
    }
    const delegationAt = this.lastDelegationCreatedAt;
    if (delegationAt !== null && delegationAt <= now && now - delegationAt <= this.delegationLookbackMs) {
      return true;
    }
    return false;
  }

  private resolveArmed(
    armed: ArmedPromise,
    reason: DispatchResolveReason,
    at: number,
    message?: string,
  ): void {
    this.clearTimer();
    armed.status = 'resolved';
    armed.resolvedAt = at;
    armed.resolvedReason = reason;
    if (this.armed === armed) this.armed = armed;
    if (message !== undefined) {
      this.log('info', message, {
        at,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        resolved: true,
        resolvedReason: reason,
      });
    }
  }

  private isToolBusy(): boolean {
    if (this.inFlight.size > 0) return true;
    try {
      return this.hasInFlightToolsFn?.() === true;
    } catch {
      return false;
    }
  }

  private triggerReasonFor(armed: ArmedPromise): DispatchReminderTrigger {
    if (armed.waitedForInFlight === true) return 'tool-in-flight-cleared';
    if (armed.cooldownDeferred === true) return 'cooldown-elapsed';
    return 'deadline';
  }

  /** Schedule (or cancel) the single wake-up for the armed promise. */
  private schedule(now: number): void {
    this.clearTimer();
    const armed = this.armed;
    if (this.disposed || armed === null || armed.status !== 'armed') return;
    if (!this.attached || this.paused) return;
    if (this.reviewing) {
      // B1: a new (or extended) promise armed while a review is pending must
      // not lose its timer. runReview's finally re-schedules every still-armed
      // promise, even when it superseded the promise under review.
      this.reviewReschedulePending = true;
      return;
    }
    let due = armed.deadlineAt;
    if (this.lastReminderAt !== null) {
      const cooldownAt = this.lastReminderAt + this.cooldownMs;
      if (cooldownAt > due) {
        due = cooldownAt;
        armed.cooldownDeferred = true;
      }
    }
    const delay = Math.max(0, due - now);
    const version = this.timerVersion;
    let handle: unknown;
    try {
      handle = this.setTimerFn(() => {
        if (this.disposed || version !== this.timerVersion) return;
        this.timerActive = false;
        this.timerHandle = null;
        this.timerVersion += 1;
        this.evaluate(this.nowFn());
      }, delay);
    } catch (error) {
      this.log('warn', 'timer scheduling failed', { at: now, delayMs: delay, error: String(error) });
      return;
    }
    this.timerHandle = handle;
    this.timerActive = true;
  }

  private clearTimer(): void {
    this.timerVersion += 1;
    if (this.timerActive) {
      this.timerActive = false;
      const handle = this.timerHandle;
      this.timerHandle = null;
      try {
        this.clearTimerFn(handle);
      } catch {
        /* ignore */
      }
    }
  }

  /** Deadline evaluation: deliver once if all gates pass. */
  private evaluate(now: number): void {
    const armed = this.armed;
    if (this.disposed || armed === null || armed.status !== 'armed') return;
    if (!this.attached || this.paused) return;
    if (this.reviewing) return;
    if (now < armed.deadlineAt) {
      this.schedule(now);
      return;
    }
    // A user-supplement promise is only fulfilled by an action AFTER the user
    // sentence; pre-sentence actions are not evidence for it.
    const detectedActions = armed.kind === 'supplement'
      ? this.countActionsInWindow(armed.promiseAt, now)
      : this.countActionsInWindow(armed.promiseAt - this.delegationLookbackMs, now);
    if (detectedActions >= armed.requiredActions) {
      this.resolveArmed(armed, 'task-control-action', now, 'promise resolved: enough backend actions detected before the reminder');
      return;
    }
    const cooldownUntil = this.lastReminderAt === null ? -Infinity : this.lastReminderAt + this.cooldownMs;
    if (now < cooldownUntil) {
      armed.cooldownDeferred = true;
      this.log('debug', 'due but within cooldown; deferred', {
        at: now,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        cooldownUntil,
      });
      this.schedule(now);
      return;
    }
    if (this.isToolBusy()) {
      // Do not trigger while a foreground tool call is in flight. The
      // settlement hook (noteToolSettled) re-schedules this evaluation.
      armed.waitedForInFlight = true;
      this.log('info', 'due but a foreground tool call is in flight; waiting', {
        at: now,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
      });
      return;
    }
    const triggerReason = this.triggerReasonFor(armed);
    const reviewFn = this.reviewFn;
    if (reviewFn === undefined) {
      this.deliverReminder(armed, now, triggerReason, detectedActions);
      return;
    }
    const candidate: WatchdogReviewCandidate = {
      kind: armed.kind === 'supplement' ? 'supplement' : 'dispatch',
      triggerText: armed.triggerText,
      at: armed.promiseAt,
      strict: armed.kind === 'supplement' ? false : (!armed.broad || armed.requiredActions > 1),
      requiredCount: armed.requiredActions,
      detectedCount: detectedActions,
    };
    const reviewKey = `${candidate.strict ? '1' : '0'}\u0000${candidate.requiredCount}\u0000${candidate.detectedCount}`;
    // m1: the same promise with unchanged inputs reuses the verdict already
    // obtained for it (e.g. after a tool call extended the deadline during a
    // review); the model is not called twice for the same evaluation.
    const cached = armed.reviewCache;
    if (cached !== undefined && cached.key === reviewKey) {
      this.applyReviewVerdict(
        armed,
        candidate,
        cached.verdict,
        triggerReason,
        detectedActions,
        cached.latencyMs,
      );
      return;
    }
    this.reviewing = true;
    void this.runReview(reviewFn, candidate, armed, triggerReason, detectedActions, reviewKey);
  }

  /**
   * Race one review callback against the full-callback deadline
   * (WATCHDOG_REVIEW_TIMEOUT_MS). Never rejects: a throw, a rejection or a
   * timeout all resolve to `undefined` (fallback to the rule path), and a late
   * settlement of the losing promise is always observed so it can never become
   * an unhandled rejection.
   */
  private awaitReviewWithTimeout(
    reviewFn: (candidate: WatchdogReviewCandidate) => Promise<WatchdogReviewVerdict | undefined>,
    candidate: WatchdogReviewCandidate,
  ): Promise<WatchdogReviewVerdict | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (verdict: WatchdogReviewVerdict | undefined): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          try {
            clearTimeout(timer);
          } catch {
            /* ignore */
          }
        }
        resolve(verdict);
      };
      try {
        timer = setTimeout(() => {
          finish(undefined);
        }, this.reviewTimeoutMs);
        try {
          (timer as unknown as { unref?: () => void }).unref?.();
        } catch {
          /* ignore */
        }
      } catch {
        timer = undefined;
      }
      let pending: Promise<WatchdogReviewVerdict | undefined>;
      try {
        pending = Promise.resolve(reviewFn(candidate));
      } catch {
        finish(undefined);
        return;
      }
      pending.then(
        (verdict) => finish(verdict),
        () => finish(undefined),
      );
    });
  }

  /**
   * Apply one (possibly undefined) review verdict to the currently armed
   * promise: re-validate state, apply the strict/loose threshold and either
   * deliver, veto, or fall back to the deterministic rule path.
   */
  private applyReviewVerdict(
    armed: ArmedPromise,
    candidate: WatchdogReviewCandidate,
    verdict: WatchdogReviewVerdict | undefined,
    triggerReason: DispatchReminderTrigger,
    detectedActions: number,
    reviewLatencyMs: number,
  ): void {
    if (this.disposed) return;
    if (this.armed !== armed || armed.status !== 'armed') return;
    if (!this.attached || this.paused) return;
    const now = this.nowFn();
    if (now < armed.deadlineAt) {
      this.schedule(now);
      return;
    }
    if (this.isToolBusy()) {
      armed.waitedForInFlight = true;
      return;
    }
    const outcome = decideReviewOutcome(verdict, candidate.strict);
    const safeReasonCode = normalizeReviewReasonCodeForLog(verdict?.reasonCode);
    if (outcome.action === 'suppress') {
      this.resolveArmed(armed, 'review-veto', now, 'review vetoed the reminder; promise resolved without reminding');
      this.log('info', 'review vetoed the reminder', {
        at: now,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        strict: candidate.strict,
        remind: false,
        reasonCode: verdict === undefined ? null : safeReasonCode,
        reviewLatencyMs,
        resolved: true,
        resolvedReason: 'review-veto',
      });
      return;
    }
    if (outcome.action === 'remind') {
      this.deliverReminder(armed, now, triggerReason, detectedActions, outcome.factLine, {
        reviewed: true,
        reasonCode: safeReasonCode,
        latencyMs: reviewLatencyMs,
      });
      return;
    }
    // Debug: with watchdog=off the callback returns undefined by design.
    this.log('debug', 'review verdict unavailable; using deterministic rule path', {
      at: now,
      promiseAt: armed.promiseAt,
      kind: armed.kind,
      strict: candidate.strict,
      reviewed: false,
      reviewLatencyMs,
    });
    this.deliverReminder(armed, now, triggerReason, detectedActions, undefined, {
      reviewed: false,
      latencyMs: reviewLatencyMs,
    });
  }

  /**
   * Call the optional review callback (with the full-callback timeout),
   * re-validate state after the await, and either deliver (with the validated
   * factLine), veto, or fall back to the deterministic rule path. Every
   * failure path falls back to the rule path; `finally` always clears
   * `reviewing` and re-arms the timer for whatever promise is still armed
   * (including a promise that superseded the one under review, B1).
   */
  private async runReview(
    reviewFn: (candidate: WatchdogReviewCandidate) => Promise<WatchdogReviewVerdict | undefined>,
    candidate: WatchdogReviewCandidate,
    armed: ArmedPromise,
    triggerReason: DispatchReminderTrigger,
    detectedActions: number,
    reviewKey: string,
  ): Promise<void> {
    const startedAt = this.nowFn();
    let verdict: WatchdogReviewVerdict | undefined;
    try {
      verdict = await this.awaitReviewWithTimeout(reviewFn, candidate);
    } catch (error) {
      verdict = undefined;
      this.log('warn', 'review callback threw; falling back to deterministic rules', {
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        error: String(error).slice(0, 200),
      });
    }
    try {
      const reviewLatencyMs = Math.max(0, this.nowFn() - startedAt);
      // m1: remember the obtained verdict on the promise (only a real verdict;
      // undefined/timeout keeps the rule fallback and may be retried later).
      if (verdict !== undefined && !this.disposed) {
        armed.reviewCache = { key: reviewKey, verdict, latencyMs: reviewLatencyMs };
      }
      this.applyReviewVerdict(armed, candidate, verdict, triggerReason, detectedActions, reviewLatencyMs);
    } catch (error) {
      // A failure inside the post-review logic must still fall back to the
      // deterministic rule path and must never leave an unhandled rejection.
      this.log('warn', 'review completion failed; falling back to deterministic rules', {
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        error: String(error).slice(0, 200),
      });
      try {
        if (
          !this.disposed
          && this.armed === armed
          && armed.status === 'armed'
          && this.attached
          && !this.paused
        ) {
          const now = this.nowFn();
          if (now >= armed.deadlineAt && !this.isToolBusy()) {
            this.deliverReminder(armed, now, triggerReason, detectedActions);
          }
        }
      } catch {
        /* ignore */
      }
    } finally {
      this.reviewing = false;
      this.reviewReschedulePending = false;
      if (!this.disposed) {
        try {
          // B1: re-arm the timer for every still-armed promise — even when the
          // reviewed promise was superseded while the review was pending.
          this.schedule(this.nowFn());
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** Mark the armed promise reminded, build the text and call `deliver`. */
  private deliverReminder(
    armed: ArmedPromise,
    now: number,
    triggerReason: DispatchReminderTrigger,
    detectedActions: number,
    factLine?: string,
    reviewMeta?: { reviewed: boolean; reasonCode?: string; latencyMs: number },
  ): void {
    this.reminderCount += 1;
    const reminderIndex = this.reminderCount;
    this.lastReminderAt = now;
    armed.status = 'reminded';
    armed.remindedAt = now;
    const info: DispatchReminderInfo = {
      kind: armed.kind,
      promiseAt: armed.promiseAt,
      deadlineAt: armed.deadlineAt,
      triggeredAt: now,
      triggerReason,
      reminderIndex,
      graceMs: this.graceMs,
      cooldownMs: this.cooldownMs,
      requiredActions: armed.requiredActions,
      detectedActions,
      ...(reviewMeta !== undefined
        ? {
            reviewed: reviewMeta.reviewed,
            ...(reviewMeta.reasonCode !== undefined ? { reviewReasonCode: reviewMeta.reasonCode } : {}),
            reviewLatencyMs: reviewMeta.latencyMs,
          }
        : {}),
    };
    // count = 0 keeps the existing text; 0 < count < N uses the count-aware
    // text ("你承诺了 N 件事，目前只检测到 count 个后台动作；…").
    const baseText = armed.kind === 'supplement'
      ? DISPATCH_SUPPLEMENT_REMINDER_TEXT
      : armed.requiredActions > 1 && detectedActions > 0
        ? DISPATCH_PROMISE_PARTIAL_REMINDER_TEXT(armed.requiredActions, detectedActions)
        : DISPATCH_PROMISE_REMINDER_TEXT;
    // The instruction sentence always comes from code; a validated factLine is
    // appended in parentheses.
    const reminderText = factLine !== undefined ? `${baseText}（${factLine}）` : baseText;
    let delivered = false;
    try {
      const result = this.deliverFn?.(reminderText, info);
      delivered = result !== false;
    } catch (error) {
      this.log('warn', 'delivery callback threw', {
        at: now,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        triggerReason,
        reminderIndex,
        requiredActions: armed.requiredActions,
        detectedActions,
        error: String(error),
      });
    }
    this.log('info', 'reminder triggered', {
      at: now,
      promiseAt: armed.promiseAt,
      kind: armed.kind,
      deadlineAt: armed.deadlineAt,
      triggerReason,
      reminderIndex,
      requiredActions: armed.requiredActions,
      detectedActions,
      ...(reviewMeta !== undefined
        ? {
            reviewed: reviewMeta.reviewed,
            ...(reviewMeta.reasonCode !== undefined ? { reviewReasonCode: reviewMeta.reasonCode } : {}),
            reviewLatencyMs: reviewMeta.latencyMs,
          }
        : {}),
      delivered,
      resolved: false,
    });
  }

  private log(level: 'debug' | 'info' | 'warn', message: string, meta: Record<string, unknown>): void {
    const logger = this.logger;
    if (logger === undefined) return;
    try {
      const fn = level === 'debug' ? logger.debug : level === 'info' ? logger.info : logger.warn;
      if (typeof fn === 'function') fn.call(logger, `${LOG_PREFIX}: ${message}`, meta);
    } catch {
      /* logging must never affect the voice path */
    }
  }
}

/** Alias kept short for callers that prefer the module's name. */
export { DispatchPromiseWatchdog as DispatchWatchdog };
