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
 *  - A delegation created AFTER the sentence resolves it. A delegation
 *    created at most 15 s BEFORE the sentence (same-turn "create, then
 *    speak") resolves it as `delegation-just-before`. The 15 s look-back is
 *    deliberately short; a longer window would silence a new promise to
 *    dispatch something else.
 *  - CLAIM mode ("已经派好了") additionally treats as truthful: a delegation
 *    created within 120 s before the sentence, a task created within 120 s,
 *    or a task that is still non-terminal. PROMISE mode ignores that long
 *    window.
 *  - Past-time markers (刚才/之前/上次/昨天/前天/那时) or a completed aspect
 *    right after a promise-shaped phrase make the sentence a CLAIM, never a
 *    future promise. "派出去没(有)" style questions are rejected outright.
 *  - The manager arms only on the authoritative `done` final transcript;
 *    interrupted/fallback captions never arm.
 *  - No per-call reminder cap. Every new promise sentence can arm again; two
 *    reminders are at least COOLDOWN_MS apart (the later one is deferred, not
 *    dropped). One promise is reminded at most once.
 *  - No protocol / wire / diagnostics-schema changes. Only metadata (times,
 *    kind, reason, delivered flag) is logged; never the transcript text.
 *  - Clock, timers, delivery and the in-flight probe are injectable so the
 *    state machine is unit-testable without real time.
 */

/** A sentence that commits to dispatch ("promise") or asserts it happened ("claim"). */
export type DispatchPromiseKind = 'promise' | 'claim';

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
 * Past-time markers: a sentence containing one of these is about something
 * that already happened, so a promise-shaped phrase in it is a CLAIM (past
 * tense), never a future promise. It then goes through the claim-mode long
 * window (120 s delegation/task, or a non-terminal task); with no real task
 * evidence at all it still reminds.
 */
const PAST_TIME_MARKER_PATTERN = /刚才|之前|上次|昨天|前天|那时/;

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

/** Mask (remove) claim spans before looking for a future promise. */
const CLAIM_MASK_PATTERN = /已(?:经)?派|派好了|派出去了|已(?:经)?安排|已(?:经)?交给(?:后端|后台)|交上去了/g;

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
    // ASCII question mark (transcripts may normalize punctuation).
    '\\?',
  ].join('|'),
);

const SENTENCE_CHUNK_PATTERN = /[^。！？；\n]+[。！？；\n]*/g;

interface ScannedSentence {
  kind: DispatchPromiseKind;
  sentence: string;
}

function firstMatchIndex(sentence: string, patterns: readonly RegExp[]): number {
  let best = -1;
  for (const pattern of patterns) {
    const match = pattern.exec(sentence);
    if (match !== null && (best < 0 || match.index < best)) best = match.index;
  }
  return best;
}

/**
 * Split on 。！？；\n (the delimiter stays attached to its sentence so a
 * trailing ？/？ still counts as a question marker), then return the first
 * sentence that matches a claim or promise pattern and contains no
 * negation/question marker.
 */
function scanDispatchPromise(text: string): ScannedSentence | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const chunks = text.match(SENTENCE_CHUNK_PATTERN);
  if (chunks === null) return undefined;
  for (const raw of chunks) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    if (NEGATION_OR_QUESTION_PATTERN.test(sentence)) continue;
    const claimIndex = firstMatchIndex(sentence, CLAIM_PATTERNS);
    // Remove claim spans so "派出去了" is a claim, not the promise "派出去".
    const promiseText = sentence.replace(CLAIM_MASK_PATTERN, '');
    const promiseIndex = firstMatchIndex(promiseText, PROMISE_PATTERNS);
    if (promiseIndex >= 0) {
      // Past tense / completed aspect is NOT a promise: route it to claim mode
      // (so the 120 s / non-terminal task evidence can suppress it).
      const pastTime = PAST_TIME_MARKER_PATTERN.test(sentence);
      const completed = PROMISE_COMPLETED_PATTERNS.some((pattern) => pattern.test(promiseText));
      return { kind: pastTime || completed ? 'claim' : 'promise', sentence };
    }
    if (claimIndex >= 0) return { kind: 'claim', sentence };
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

/** Stable key for "the same sentence" (ignores whitespace and trailing punctuation). */
function sentenceKey(sentence: string): string {
  return sentence.replace(/\s+/g, '').replace(/[。！？；!?]+$/g, '');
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
  | 'disposed';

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
}

/** Result of feeding one finalized assistant caption (undefined = no promise). */
export interface DispatchArmDecision {
  kind: DispatchPromiseKind;
  armed: boolean;
  reason: 'armed' | 'duplicate-sentence' | 'delegation-just-before' | 'existing-task';
}

interface ArmedPromise {
  kind: DispatchPromiseKind;
  key: string;
  promiseAt: number;
  deadlineAt: number;
  /** Snapshot of "the turn already contained a foreground function call". */
  hadToolCallInTurn: boolean;
  status: 'armed' | 'reminded' | 'resolved';
  remindedAt?: number;
  resolvedAt?: number;
  resolvedReason?: DispatchResolveReason;
  /** True when the cooldown deferred an otherwise-due reminder. */
  cooldownDeferred?: boolean;
  /** True only when an evaluate() call was actually held back by an in-flight tool call. */
  waitedForInFlight?: boolean;
}

const MAX_SEEN_SENTENCES = 512;
const MAX_TASK_RECORDS = 2048;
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
    const hit = scanDispatchPromise(text);
    if (hit === undefined) return undefined;
    const key = sentenceKey(hit.sentence);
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
    // Foreground tool calls (before or after the promise sentence) NEVER
    // suppress a reminder: a read-only query such as voice_tasks followed by
    // "I'll hand it to the backend" and then no delegation is exactly the
    // failure path this watchdog exists for. The per-turn snapshot is only
    // recorded for metadata; calls after the promise extend the deadline.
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
      promiseAt: when,
      deadlineAt: when + this.graceMs,
      hadToolCallInTurn,
      status: 'armed',
    };
    this.armed = next;
    this.log('info', 'armed', {
      at: when,
      promiseAt: next.promiseAt,
      kind: next.kind,
      deadlineAt: next.deadlineAt,
      hadToolCallInTurn,
      graceMs: this.graceMs,
    });
    this.schedule(when);
    return { kind: hit.kind, armed: true, reason: 'armed' };
  }

  /**
   * A foreground function call started. Marks the turn as having used a tool;
   * when a promise is pending and this call came after it, the deadline is
   * extended to max(current deadline, at + graceMs). When `callId` is given
   * the call also counts as in flight until noteToolSettled(callId).
   */
  noteToolCall(at?: number, callId?: string): void {
    const when = this.at(at);
    this.turnHadToolCall = true;
    if (typeof callId === 'string' && callId.length > 0) this.inFlight.add(callId);
    const armed = this.armed;
    if (armed === null || armed.status !== 'armed' || when < armed.promiseAt) return;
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

  /** Inbound `session.delegation.created`: a promise made earlier is fulfilled. */
  noteDelegationCreated(at?: number): void {
    if (this.disposed) return;
    const when = this.at(at);
    // Remember it for the short "delegation just before the sentence" check
    // and for claim-mode evidence, even when nothing is armed right now.
    if (this.lastDelegationCreatedAt === null || when > this.lastDelegationCreatedAt) {
      this.lastDelegationCreatedAt = when;
    }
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
    this.resolveArmed(armed, 'delegation-created', when, 'promise resolved: delegation created');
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
    this.lastReminderAt = null;
    this.reminderCount = 0;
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
    this.turnHadToolCall = false;
    this.lastReminderAt = null;
    this.reminderCount = 0;
    this.attached = false;
    this.paused = false;
  }

  /** Read-only metadata snapshot (tests / debugging; never includes transcript text). */
  snapshot(): {
    disposed: boolean;
    attached: boolean;
    paused: boolean;
    armed: { kind: DispatchPromiseKind; promiseAt: number; deadlineAt: number; status: string } | null;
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
        : { kind: this.armed.kind, promiseAt: this.armed.promiseAt, deadlineAt: this.armed.deadlineAt, status: this.armed.status },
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
    if (now < armed.deadlineAt) {
      this.schedule(now);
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
    };
    let delivered = false;
    try {
      const result = this.deliverFn?.(DISPATCH_PROMISE_REMINDER_TEXT, info);
      delivered = result !== false;
    } catch (error) {
      this.log('warn', 'delivery callback threw', {
        at: now,
        promiseAt: armed.promiseAt,
        kind: armed.kind,
        deadlineAt: armed.deadlineAt,
        triggerReason,
        reminderIndex,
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
