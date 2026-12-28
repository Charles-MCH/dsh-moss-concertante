/**
 * Interaction bridge for the MOSS Concertante foreground.
 *
 * Registers two Cordis answerer waterfalls with `{prepend:true}` so the plugin
 * sits BEFORE DSH's Remote forwarder (api-remotes):
 *   - `user-questions/request` -> `{answers:[{id,selected,custom?}]}`
 *   - `approval/request`       -> 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
 *
 * Binding: only a request raised by the CURRENT voice target session while a
 * call is active is bridged; everything else is a pure pass-through
 * (`return next()`), so the normal DSH PC UI keeps working unchanged.
 *
 * Two classes of "user questions" exist in DSH:
 *   - ordinary questions: announced to MOSS (spoken original text + options)
 *     and answerable by the owner on PC, on the phone, or through the
 *     `dsh_answer_question` tool after the owner spoke the answer;
 *   - approval-class questions carrying `intent.kind === 'approval'` (CUA
 *     application-access consent, fixed approve/reject/remember labels) or
 *     `intent.kind === 'plan-review'` (approve the plan / decline it). These
 *     are NEVER announced as answerable ordinary questions, NEVER
 *     `forwardedToMoss`, NEVER listed by `pendingInteractions()` or accepted
 *     by `resolveQuestion()`. The phone/UI may only submit a fixed decision
 *     (`approve` / `reject` / `remember-approve` / `remember-reject`), which
 *     the Host maps onto the original option labels; the raw "Always allow"
 *     label can never be granted through a generic answers submission.
 * The legacy `approval/request` waterfall keeps its fixed outcome vocabulary.
 *
 * Failure semantics: an aborted request or a disposed bridge settles every
 * pending promise fail-closed (approval/request -> 'unavailable'/'cancelled',
 * user-questions -> rejected Error). A remote timeout only removes the remote
 * possibility: while the PC branch is still pending the entry stays listed as
 * `waitingForLocal` and is NOT reported resolved yet; the single resolved
 * notice fires only when the request reaches a final state.
 *
 * PC card dismissal (M8): DSH 0.3.0-rc.4 has no "withdraw by requestId" API on
 * the Host, but the Host->Client cancel path (cancelRemoteEvent) is driven by
 * the request's AbortSignal. The bridge therefore hands `next()` its own
 * branch signal (relaying the original signal) and aborts it when the phone or
 * MOSS wins, so the native PC card closes through its own abort path. This
 * relies on the borrowed request object exposing a writable `signal`; it is a
 * guarded compatibility layer (skipped when frozen) until DSH offers a formal
 * withdraw API.
 */
import { randomUUID } from 'node:crypto';
import type {
  AskUserQuestionItem,
  PendingVoiceInteraction,
  QuestionAnswerItem,
  QuestionResolutionPort,
} from './sessions/ports.js';

export const APPROVAL_OUTCOMES = ['allowed-once', 'rejected', 'cancelled', 'unavailable'] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];
export type RemoteAnswerOutcome = 'allowed-once' | 'rejected' | 'cancelled';

/** Fixed decision vocabulary accepted from the phone/UI for intent approvals. */
export const INTENT_DECISIONS = ['approve', 'reject', 'remember-approve', 'remember-reject'] as const;
export type IntentDecision = (typeof INTENT_DECISIONS)[number];

export const DEFAULT_INTERACTION_TIMEOUT_MS = 300_000;

/**
 * Display limits for everything that leaves the Host towards MOSS or a remote
 * UI (applied after full scrubbing — never before). The payload budget is total.
 */
export const INTERACTION_LIMITS = {
  id: 256,
  question: 4000,
  optionLabel: 500,
  optionDescription: 2000,
  detail: 100_000,
  reason: 8000,
  generic: 100_000,
  toolArguments: 200_000,
  subject: 512,
  icon: 4096,
  maxQuestions: 64,
  maxOptions: 100,
  maxPayloadDepth: 8,
  maxPayloadKeys: 128,
  maxPayloadItems: 128,
  maxPayloadChars: 512_000,
} as const;

const SCRUB_FAILED_TEXT = '[脱敏失败：内容已隐藏]';
const SCRUB_FAILED_PAYLOAD = Object.freeze({ unavailable: true, redacted: true });

/** Minimal Cordis-context surface used to register the waterfalls. */
export interface InteractionHostContext {
  on?: (
    event: string,
    handler: (...args: any[]) => any,
    options?: { prepend?: boolean },
  ) => (() => void) | void;
}

export interface TimersLike {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ResolvedNotice {
  readonly requestId: string;
  readonly sessionId: string;
  readonly kind: 'question' | 'approval';
  readonly winner: 'local' | 'remote' | 'moss' | 'timeout' | 'cancelled' | 'disposed';
}

/** Normalized (never paraphrased) presentation intent of one question. */
export interface InteractionIntent {
  readonly kind: 'approval' | 'plan-review';
  /** Option label granting the scope / approving the plan. */
  readonly approve: string;
  /** Option label declining: `reject` for approval; first non-approve option for plan-review. */
  readonly reject: string;
  /** Persistent choices paired behind a remember toggle (approval intent only). */
  readonly remember?: { readonly approve: string; readonly reject: string };
  readonly subject?: { readonly name: string; readonly icon?: string };
  readonly display?: unknown;
  readonly callId?: string;
  /** True only when the declared labels are all offered and unambiguous. */
  readonly valid: boolean;
}

/** AskUserQuestionItem plus the preserved (normalized) presentation intent. */
export type InteractionQuestionItem = AskUserQuestionItem & { readonly intent?: InteractionIntent };

/** One pending interaction as shown to the phone/PC UI (original payload, scrubbed + clamped). */
export interface UiPendingInteraction {
  readonly requestId: string;
  readonly kind: 'question' | 'approval';
  readonly sessionId: string;
  readonly toolName?: string;
  readonly payload: unknown;
  readonly questions: readonly InteractionQuestionItem[];
  readonly forwardedToMoss: boolean;
  readonly createdAt: number;
  /** Present for approval-class questions (intent approval / plan-review); absent for plain questions. */
  readonly intent?: InteractionIntent;
  /** True when the remote branch expired but the PC branch is still pending (not answerable remotely). */
  readonly waitingForLocal?: boolean;
}

export interface InteractionAnnounceQuestion {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly InteractionQuestionItem[];
  readonly toolName?: string;
}

export interface InteractionAnnounceApproval {
  readonly requestId: string;
  readonly sessionId: string;
  readonly toolName?: string;
  readonly reason?: string;
  readonly intent?: 'approval' | 'plan-review';
  readonly subjectName?: string;
}

/** Answer payload accepted from the phone / PC plugin UI. */
export interface InteractionAnswerPayload {
  readonly answers?: unknown;
  readonly outcome?: unknown;
  readonly decision?: unknown;
  readonly remember?: unknown;
}

/** Answer schema outcome: normalized answers or a machine-readable rejection reason. */
export type InteractionAnswerValidation =
  | { readonly ok: true; readonly answers: QuestionAnswerItem[] }
  | { readonly ok: false; readonly reason: string };

export interface InteractionBridgeOptions {
  ctx?: InteractionHostContext;
  /** Whether an authenticated phone client is online right now. Default: false. */
  hasRemoteClient?: () => boolean;
  /**
   * True while a voice call is active. Questions/approvals are only bridged
   * (and announced to MOSS) for the current voice target while this holds —
   * a phone being online is NOT required (MOSS can answer desktop-only).
   * When omitted it falls back to `hasRemoteClient` for backward compatibility.
   */
  hasActiveCall?: () => boolean;
  /**
   * Binding predicate: true only when `sessionId` is the CURRENT voice target
   * (selected target === sessionId AND still whitelisted AND a call is live).
   * Requests from any other session are pure pass-through (`return next()`),
   * never announced, never answerable through MOSS or the phone UI.
   * When omitted (direct construction in tests) every session is eligible.
   */
  isVoiceTarget?: (sessionId: string) => boolean;
  /** Announce an ordinary question to the MOSS foreground (spoken commentary). */
  announceQuestion?: (info: InteractionAnnounceQuestion) => boolean | void | Promise<boolean | void>;
  /** Emit a short spoken "需要审批" hint; approvals can never be answered by MOSS. */
  announceApproval?: (info: InteractionAnnounceApproval) => boolean | void | Promise<boolean | void>;
  /** Tell the other side (phone/PC) that a request is settled; late answers are ignored. */
  notifyResolved?: (info: ResolvedNotice) => void;
  /** Fired whenever pending entries change (for UI state refresh). */
  onPendingChanged?: () => void;
  /** Fired when a new pending interaction appears, and again (same requestId, complete payload) when enriched. */
  onNew?: (entry: UiPendingInteraction) => void;
  /**
   * Resolve the original tool-call arguments for an approval by callId.
   * Best effort: return undefined when unavailable. The result is scrubbed by the caller.
   */
  lookupToolArguments?: (sessionId: string, callId: string) => Promise<string | undefined> | string | undefined;
  /** Full secret scrubber for any text leaving the bridge (MOSS announcement / remote UI). Failures fail closed. */
  scrubText?: (text: string) => string;
  /** Structured scrubber for payloads (M10). Failures fail closed (payload withheld). */
  scrubPayload?: (payload: unknown) => unknown;
  /** Remote-answer timeout; 0 disables the timer (only the request signal can cancel). Default 300000ms. */
  timeoutMs?: number;
  randomUUID?: () => string;
  now?: () => number;
  timers?: TimersLike;
  logger?: { debug?(...a: unknown[]): void; info?(...a: unknown[]): void; warn?(...a: unknown[]): void; error?(...a: unknown[]): void };
}

export interface QuestionRequestLike {
  readonly questions?: unknown;
  readonly agent?: any;
  readonly signal?: AbortSignal;
  readonly wait?: { readonly callId?: string; readonly timed?: boolean };
  readonly timeout?: { readonly id?: unknown };
  readonly [key: string]: unknown;
}

export interface ApprovalRequestLike {
  readonly agent?: any;
  readonly toolName?: string;
  readonly callId?: string;
  readonly reason?: string;
  readonly displayReason?: unknown;
  readonly signal?: AbortSignal;
  readonly [key: string]: unknown;
}

interface PendingRecord {
  readonly requestId: string;
  /** Classification used by the UI / answer paths. Intent approvals are approval-class. */
  readonly kind: 'question' | 'approval';
  /** Which waterfall produced this record; decides the shape of the resolved value. */
  readonly source: 'question' | 'approval';
  readonly sessionId: string;
  readonly toolName?: string;
  /** Raw (original) normalized questions — Host memory only; used for validation + label mapping. */
  readonly questions: InteractionQuestionItem[];
  /** Scrubbed + clamped questions for MOSS / remote UIs. Aligned 1:1 by index with `questions`. */
  readonly uiQuestions: InteractionQuestionItem[];
  /** Scrubbed + clamped payload for remote UIs. */
  uiPayload: unknown;
  /** True when any scrub attempted for this record failed (announcements fail closed). */
  scrubFailed: boolean;
  readonly approvalOutcomeHint?: string;
  readonly createdAt: number;
  /** True only for DSH timed waits (`wait.timed === true`); enables the legal skipped answer. */
  readonly timed: boolean;
  forwardedToMoss: boolean;
  /**
   * H1/L2: the concrete announcement for this record (approval hint or
   * question speech) was really accepted by the voice path. Only set when
   * `announceQuestion` / `announceApproval` returned exactly `true` (or a
   * Promise that resolved to `true` after the notice was durably persisted);
   * missing callbacks, a `false` return, a throw, a rejection or a Promise
   * resolving non-true leave it `false`, so the Host keeps the executor's
   * generic waiting_user hint as the fallback instead of suppressing it for a
   * notice that was never spoken.
   */
  announced: boolean;
  /**
   * L2: an announce callback returned a Promise and its real persistence
   * outcome is still pending. While true the record is treated as
   * announceable (the concrete notice is on its way; the generic hint must not
   * race ahead of it). Settled to false when the Promise resolves/rejects; a
   * non-true outcome leaves `announced` false so the generic waiting_user
   * hint (or the Host's replay) still fires.
   */
  announcing: boolean;
  settled: boolean;
  removed: boolean;
  remoteState: 'pending' | 'answered' | 'failed';
  localRejected: boolean;
  localRejectedError?: unknown;
  /** Whether the first `onNew` may be emitted (approvals wait for the argument lookup). */
  revealed: boolean;
  /** Resolved notice is emitted at most once (final terminal state only). */
  resolvedNotified: boolean;
  timer?: unknown;
  detachSignal?: () => void;
  abortBranch?: (reason?: unknown) => void;
  disposeBranch?: () => void;
  readonly resolve: (value: any) => void;
  readonly reject: (error: unknown) => void;
}

interface OwnedBranchSignal {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
  dispose(): void;
}

/** Create the branch signal handed to `next()`; relays the original upstream signal. */
function ownBranchSignal(upstream: AbortSignal | undefined): OwnedBranchSignal {
  const controller = new AbortController();
  const onUpstreamAbort = (): void => {
    try {
      if (!controller.signal.aborted) controller.abort(upstream?.reason);
    } catch {
      /* ignore */
    }
  };
  const usable = upstream !== undefined && upstream !== null
    && typeof (upstream as { addEventListener?: unknown }).addEventListener === 'function';
  if (usable) {
    if (upstream!.aborted) onUpstreamAbort();
    else {
      try {
        upstream!.addEventListener('abort', onUpstreamAbort, { once: true });
      } catch {
        /* relay unavailable: still hand out the owned signal */
      }
    }
  }
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => {
      if (controller.signal.aborted) return;
      try {
        controller.abort(reason);
      } catch {
        /* ignore */
      }
    },
    dispose: () => {
      if (!usable) return;
      try {
        upstream!.removeEventListener('abort', onUpstreamAbort);
      } catch {
        /* ignore */
      }
    },
  };
}

/** Fail-closed error for rejected ordinary-question requests. */
export function makeUnavailableError(message = '交互通道不可用'): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.name = 'InteractionUnavailableError';
  error.code = 'UNAVAILABLE';
  return error;
}

function abortError(signal: AbortSignal | undefined, fallbackMessage: string): unknown {
  if (signal && signal.reason !== undefined && signal.reason !== null) return signal.reason;
  const error = new Error(fallbackMessage) as Error & { code?: string };
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function agentSessionId(agent: unknown): string {
  if (!isRecord(agent)) return '';
  const session = isRecord(agent.session) ? agent.session : undefined;
  const id = session?.id ?? session?.sessionId ?? agent.sessionId ?? agent.id;
  return typeof id === 'string' ? id : '';
}

function clampText(text: string, max: number): string {
  if (typeof text !== 'string') return '';
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Deep-copy JSON-like untrusted data with bounded depth/size (no functions, no symbols). */
function clonePlain(value: unknown, depth = 0): unknown {
  if (depth > INTERACTION_LIMITS.maxPayloadDepth) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, INTERACTION_LIMITS.maxPayloadItems).map((entry) => clonePlain(entry, depth + 1));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= INTERACTION_LIMITS.maxPayloadKeys) break;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      count += 1;
      const copied = clonePlain(entry, depth + 1);
      if (copied !== undefined) out[key] = copied;
    }
    return out;
  }
  return undefined;
}

/** Normalize a raw `intent` declaration against the offered option labels (never invent labels). */
function normalizeIntent(raw: unknown, optionLabels: readonly string[]): InteractionIntent | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === 'approval') {
    const approve = typeof raw.approve === 'string' ? raw.approve : '';
    const reject = typeof raw.reject === 'string' ? raw.reject : '';
    const intent: { -readonly [K in keyof InteractionIntent]: InteractionIntent[K] } = {
      kind: 'approval',
      approve,
      reject,
      valid: false,
    };
    if (isRecord(raw.remember) && typeof raw.remember.approve === 'string' && typeof raw.remember.reject === 'string') {
      intent.remember = { approve: raw.remember.approve, reject: raw.remember.reject };
    }
    if (isRecord(raw.subject) && typeof raw.subject.name === 'string') {
      intent.subject = {
        name: raw.subject.name,
        ...(typeof raw.subject.icon === 'string' ? { icon: raw.subject.icon } : {}),
      };
    }
    if (raw.display !== undefined) {
      const display = clonePlain(raw.display);
      if (display !== undefined) intent.display = display;
    }
    const required: string[] = [approve, reject];
    if (intent.remember) required.push(intent.remember.approve, intent.remember.reject);
    const offered = required.every((label) => label.length > 0 && optionLabels.includes(label));
    const distinct = new Set(required).size === required.length;
    intent.valid = offered && distinct && optionLabels.length === required.length;
    return intent;
  }
  if (raw.kind === 'plan-review') {
    const approve = typeof raw.approve === 'string' ? raw.approve : '';
    const others = optionLabels.filter((label) => label !== approve);
    const reject = others.length > 0 ? others[0]! : '';
    const intent: { -readonly [K in keyof InteractionIntent]: InteractionIntent[K] } = {
      kind: 'plan-review',
      approve,
      reject,
      valid: approve.length > 0 && reject.length > 0 && optionLabels.includes(approve),
    };
    if (typeof raw.callId === 'string') intent.callId = raw.callId;
    if (raw.display !== undefined) {
      const display = clonePlain(raw.display);
      if (display !== undefined) intent.display = display;
    }
    return intent;
  }
  return undefined;
}

/** Normalize the original `questions` payload into plain AskUserQuestionItem objects (never paraphrase it). */
function normalizeQuestions(raw: unknown): InteractionQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: InteractionQuestionItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.id !== 'string' || entry.id.length === 0) continue;
    if (typeof entry.question !== 'string') continue;
    const item: {
      id: string;
      question: string;
      detail?: string;
      header?: string;
      options?: { label: string; description?: string }[];
      multiSelect?: boolean;
      intent?: InteractionIntent;
    } = { id: entry.id, question: entry.question };
    if (typeof entry.detail === 'string') item.detail = entry.detail;
    if (typeof entry.header === 'string') item.header = entry.header;
    if (entry.multiSelect === true) item.multiSelect = true;
    const optionLabels: string[] = [];
    if (Array.isArray(entry.options)) {
      const options: { label: string; description?: string }[] = [];
      for (const option of entry.options) {
        if (!isRecord(option) || typeof option.label !== 'string') continue;
        optionLabels.push(option.label);
        options.push(
          typeof option.description === 'string'
            ? { label: option.label, description: option.description }
            : { label: option.label },
        );
      }
      item.options = options;
    }
    const intent = normalizeIntent(entry.intent, optionLabels);
    if (intent !== undefined) item.intent = intent;
    out.push(item);
  }
  return out;
}

/**
 * Unified answer schema used for local DSH answers and remote answers (M10):
 * every question answered exactly once, no unknown/duplicate ids, `selected`
 * only existing string option labels (single-select <= 1), non-string options
 * rejected, empty answers rejected. For DSH timed waits (`allowSkip`) a
 * question explicitly skipped by the user (`selected: []` and no custom) is
 * legal and normalized to `{id, selected: []}`.
 */
export function validateInteractionAnswers(
  questions: readonly InteractionQuestionItem[],
  rawAnswers: unknown,
  options: { readonly allowSkip?: boolean } = {},
): InteractionAnswerValidation {
  if (!Array.isArray(rawAnswers)) {
    return { ok: false, reason: 'answers 必须是数组，每项形如 {id, selected?, custom?}。' };
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    return { ok: false, reason: '待答问题数据无效：没有可作答的问题。' };
  }
  const byId = new Map<string, InteractionQuestionItem>();
  for (const question of questions) {
    if (!question || typeof question.id !== 'string' || question.id.length === 0) {
      return { ok: false, reason: '待答问题数据无效：问题缺少 id。' };
    }
    if (byId.has(question.id)) return { ok: false, reason: `待答问题数据无效：问题 id“${question.id}”重复。` };
    byId.set(question.id, question);
  }
  const rawById = new Map<string, Record<string, unknown>>();
  for (const item of rawAnswers as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: 'answers 的每一项必须是对象，形如 {id, selected?, custom?}。' };
    }
    const record = item as Record<string, unknown>;
    const id = record.id;
    if (typeof id !== 'string' || id.length === 0) {
      return { ok: false, reason: 'answers 的每一项都必须包含非空字符串 id。' };
    }
    if (rawById.has(id)) return { ok: false, reason: `问题“${id}”被回答了多次；每个问题必须恰好回答一次。` };
    if (!byId.has(id)) return { ok: false, reason: `答案包含未知的问题 id“${id}”；只能回答原始问题中的问题。` };
    rawById.set(id, record);
  }
  const normalized: QuestionAnswerItem[] = [];
  for (const question of questions) {
    const record = rawById.get(question.id);
    if (!record) return { ok: false, reason: `缺少问题“${question.id}”的答案；每个问题必须恰好回答一次。` };
    const rawSelected = record.selected === undefined || record.selected === null ? [] : record.selected;
    if (!Array.isArray(rawSelected)) {
      return { ok: false, reason: `问题“${question.id}”的 selected 必须是字符串数组。` };
    }
    const offered = Array.isArray(question.options) ? question.options : [];
    const labels = new Set<string>();
    for (const option of offered) {
      if (option && typeof option.label === 'string') labels.add(option.label);
    }
    const selected: string[] = [];
    const seenSelected = new Set<string>();
    for (const value of rawSelected as unknown[]) {
      if (typeof value !== 'string') {
        return { ok: false, reason: `问题“${question.id}”的 selected 只能包含字符串选项。` };
      }
      if (seenSelected.has(value)) {
        return { ok: false, reason: `问题“${question.id}”的选项“${value}”重复出现。` };
      }
      seenSelected.add(value);
      if (offered.length === 0) {
        return { ok: false, reason: `问题“${question.id}”没有选项，selected 必须为空，请用 custom 提供自由文本答案。` };
      }
      if (!labels.has(value)) {
        return {
          ok: false,
          reason: `问题“${question.id}”的选项“${value}”无效；可选选项：${[...labels].map((l) => `“${l}”`).join('、')}。`,
        };
      }
      selected.push(value);
    }
    if (question.multiSelect !== true && selected.length > 1) {
      return { ok: false, reason: `问题“${question.id}”是单选题，最多只能选择一个选项。` };
    }
    const rawCustom = record.custom;
    let custom = '';
    if (rawCustom !== undefined && rawCustom !== null) {
      if (typeof rawCustom !== 'string') return { ok: false, reason: `问题“${question.id}”的 custom 必须是字符串。` };
      custom = rawCustom.trim();
    }
    if (selected.length === 0 && custom.length === 0) {
      // DSH timed ask_user_question: an item with empty selected and no custom
      // is the user explicitly skipping that question. Only legal for timed waits.
      if (options.allowSkip === true) {
        normalized.push({ id: question.id, selected: [] });
        continue;
      }
      return {
        ok: false,
        reason: offered.length === 0
          ? `问题“${question.id}”没有选项，必须提供非空的 custom 自由文本答案。`
          : `问题“${question.id}”没有给出答案；请选择有效选项或提供 custom 文本。`,
      };
    }
    normalized.push({ id: question.id, selected, ...(custom.length > 0 ? { custom } : {}) });
  }
  return { ok: true, answers: normalized };
}

/* -------------------------------------------------------------------------- */
/* Payload scrubbing + clamping (M1/M10)                                      */
/* -------------------------------------------------------------------------- */

const LIMIT_BY_KEY: Readonly<Record<string, number>> = {
  id: INTERACTION_LIMITS.id,
  question: INTERACTION_LIMITS.question,
  header: INTERACTION_LIMITS.question,
  detail: INTERACTION_LIMITS.detail,
  label: INTERACTION_LIMITS.optionLabel,
  description: INTERACTION_LIMITS.optionDescription,
  reason: INTERACTION_LIMITS.reason,
  displayReason: INTERACTION_LIMITS.reason,
  toolArguments: INTERACTION_LIMITS.toolArguments,
  icon: INTERACTION_LIMITS.icon,
  name: INTERACTION_LIMITS.subject,
  approve: INTERACTION_LIMITS.optionLabel,
  reject: INTERACTION_LIMITS.optionLabel,
};

function limitForField(key: string | undefined, fallback: number): number {
  if (key !== undefined && Object.prototype.hasOwnProperty.call(LIMIT_BY_KEY, key)) return LIMIT_BY_KEY[key]!;
  return fallback;
}

interface ScrubState {
  remaining: number;
  failed: boolean;
}

/**
 * Recursively scrub + clamp a JSON-like payload. `scrubText` is called on
 * every string (full scrub BEFORE any truncation). If the scrubber throws the
 * raw text is never returned: the string becomes a fail-closed marker and
 * `state.failed` is set. Exported so the manager can inject it as the
 * bridge's `scrubPayload` (same limits on both sides).
 */
export function sanitizeInteractionPayload(
  value: unknown,
  scrubText: (text: string) => string,
  state: ScrubState = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false },
  depth = 0,
  key?: string,
): unknown {
  if (depth > INTERACTION_LIMITS.maxPayloadDepth) return '[内容层级过深已省略]';
  if (typeof value === 'string') {
    let scrubbed: string;
    try {
      const out = scrubText(value);
      if (typeof out !== 'string') {
        state.failed = true;
        return SCRUB_FAILED_TEXT;
      }
      scrubbed = out;
    } catch {
      state.failed = true;
      return SCRUB_FAILED_TEXT;
    }
    if (state.remaining <= 0) return '[内容过长已省略]';
    const limit = Math.min(limitForField(key, INTERACTION_LIMITS.generic), state.remaining);
    const clamped = clampText(scrubbed, limit);
    state.remaining -= clamped.length;
    return clamped;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value.slice(0, INTERACTION_LIMITS.maxPayloadItems)) {
      out.push(sanitizeInteractionPayload(entry, scrubText, state, depth + 1, key));
    }
    return out;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [entryKey, entry] of Object.entries(value)) {
      if (count >= INTERACTION_LIMITS.maxPayloadKeys) break;
      if (entryKey === '__proto__' || entryKey === 'constructor' || entryKey === 'prototype') continue;
      count += 1;
      const sanitized = sanitizeInteractionPayload(entry, scrubText, state, depth + 1, entryKey);
      if (sanitized !== undefined) out[entryKey] = sanitized;
    }
    return out;
  }
  return undefined;
}

function normalizeIntentDecision(payload: InteractionAnswerPayload | undefined): IntentDecision | null {
  if (!isRecord(payload)) return null;
  if (payload.decision !== undefined) {
    if (typeof payload.decision !== 'string') return null;
    return (INTENT_DECISIONS as readonly string[]).includes(payload.decision)
      ? (payload.decision as IntentDecision)
      : null;
  }
  if (payload.remember !== undefined && typeof payload.remember !== 'boolean') return null;
  const remember = payload.remember === true;
  if (payload.outcome === 'allowed-once') return remember ? 'remember-approve' : 'approve';
  if (payload.outcome === 'rejected') return remember ? 'remember-reject' : 'reject';
  return null;
}

export class InteractionBridge implements QuestionResolutionPort {
  private readonly ctx: InteractionHostContext | undefined;
  private hasRemoteClientFn: () => boolean;
  private readonly hasActiveCallFn: (() => boolean) | undefined;
  private readonly isVoiceTargetFn: ((sessionId: string) => boolean) | undefined;
  private readonly announceQuestionFn: InteractionBridgeOptions['announceQuestion'];
  private readonly announceApprovalFn: InteractionBridgeOptions['announceApproval'];
  private readonly notifyResolvedFn: InteractionBridgeOptions['notifyResolved'];
  private readonly onPendingChanged: InteractionBridgeOptions['onPendingChanged'];
  private readonly onNewFn: InteractionBridgeOptions['onNew'];
  private readonly lookupToolArgumentsFn: InteractionBridgeOptions['lookupToolArguments'];
  private readonly scrubTextFn: InteractionBridgeOptions['scrubText'];
  private readonly scrubPayloadFn: InteractionBridgeOptions['scrubPayload'];
  private readonly timeoutMs: number;
  private readonly randomUUID: () => string;
  private readonly now: () => number;
  private readonly timers: TimersLike;
  private readonly logger: InteractionBridgeOptions['logger'];
  private readonly pending = new Map<string, PendingRecord>();
  /** Every unsettled waterfall race, including ones whose remote branch expired (PC still pending). */
  private readonly waiting = new Set<PendingRecord>();
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  /** Whether the two waterfall listeners were installed (test/diagnostics). */
  registered = false;

  constructor(options: InteractionBridgeOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('InteractionBridge requires an options object');
    }
    this.ctx = options.ctx;
    this.hasRemoteClientFn = typeof options.hasRemoteClient === 'function' ? options.hasRemoteClient : () => false;
    this.hasActiveCallFn = typeof options.hasActiveCall === 'function' ? options.hasActiveCall : undefined;
    this.isVoiceTargetFn = typeof options.isVoiceTarget === 'function' ? options.isVoiceTarget : undefined;
    this.announceQuestionFn = options.announceQuestion;
    this.announceApprovalFn = options.announceApproval;
    this.notifyResolvedFn = options.notifyResolved;
    this.onPendingChanged = options.onPendingChanged;
    this.onNewFn = options.onNew;
    this.lookupToolArgumentsFn = options.lookupToolArguments;
    this.scrubTextFn = typeof options.scrubText === 'function' ? options.scrubText : undefined;
    this.scrubPayloadFn = typeof options.scrubPayload === 'function' ? options.scrubPayload : undefined;
    const timeoutMs = options.timeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS;
    this.timeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    this.randomUUID = typeof options.randomUUID === 'function' ? options.randomUUID : randomUUID;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        (handle as unknown as { unref?: () => void }).unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.logger = options.logger;
    this.install();
  }

  /** Register both waterfalls with `{prepend:true}` (called once from the constructor). */
  private install(): void {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.on !== 'function') return;
    try {
      const disposeQ = ctx.on(
        'user-questions/request',
        (request: QuestionRequestLike, next: () => Promise<unknown>) => this.handleQuestion(request, next),
        { prepend: true },
      );
      if (typeof disposeQ === 'function') this.disposers.push(disposeQ);
      const disposeA = ctx.on(
        'approval/request',
        (request: ApprovalRequestLike, next: () => Promise<unknown>) => this.handleApproval(request, next),
        { prepend: true },
      );
      if (typeof disposeA === 'function') this.disposers.push(disposeA);
      this.registered = true;
    } catch (error) {
      this.logger?.warn?.('dsh-moss-concertante: registering interaction waterfalls failed', error);
      this.registered = false;
    }
  }

  /** Replace the remote-client presence probe (the gateway calls this later). */
  setRemoteClientProbe(fn: () => boolean): void {
    if (typeof fn !== 'function') return;
    this.hasRemoteClientFn = fn;
  }

  /** True when an authenticated remote (phone) client is online right now. */
  hasRemoteClient(): boolean {
    if (this.disposed) return false;
    try {
      return this.hasRemoteClientFn() === true;
    } catch {
      return false;
    }
  }

  /** True while a voice call is active (legacy fallback: hasRemoteClient). */
  hasActiveCall(): boolean {
    if (this.disposed) return false;
    try {
      if (this.hasActiveCallFn) return this.hasActiveCallFn() === true;
      return this.hasRemoteClientFn() === true;
    } catch {
      return false;
    }
  }

  /** True only when the request's session is bound to the current voice target. */
  isVoiceTargetSession(sessionId: string): boolean {
    if (this.disposed) return false;
    if (!this.isVoiceTargetFn) return true; // no binding configured (legacy direct use)
    try {
      return typeof sessionId === 'string' && sessionId.length > 0 && this.isVoiceTargetFn(sessionId) === true;
    } catch {
      return false;
    }
  }

  /** Binding re-check applied at every visibility / answer / async-push boundary (M8). */
  private isBound(record: PendingRecord): boolean {
    if (this.disposed) return false;
    return this.isVoiceTargetSession(record.sessionId) && this.hasActiveCall();
  }

  /* ---------------------------------------------------------------------- */
  /* Scrubbing helpers                                                      */
  /* ---------------------------------------------------------------------- */

  private scrubStrict(text: string): { text: string; failed: boolean } {
    if (typeof text !== 'string' || text.length === 0) return { text: typeof text === 'string' ? text : '', failed: false };
    const fn = this.scrubTextFn;
    if (!fn) return { text, failed: false };
    try {
      const out = fn(text);
      if (typeof out !== 'string') return { text: SCRUB_FAILED_TEXT, failed: true };
      return { text: out, failed: false };
    } catch {
      return { text: SCRUB_FAILED_TEXT, failed: true };
    }
  }

  private scrubThrow(text: string): string {
    const result = this.scrubStrict(text);
    if (result.failed) throw new Error('interaction scrub failed');
    return result.text;
  }

  private sanitizeQuestions(questions: readonly InteractionQuestionItem[]): { questions: InteractionQuestionItem[]; failed: boolean } {
    let failed = false;
    const clean = (text: string, max: number): string => {
      const result = this.scrubStrict(text);
      if (result.failed) failed = true;
      return clampText(result.text, max);
    };
    const cleanIntent = (intent: InteractionIntent): InteractionIntent => {
      const out: { -readonly [K in keyof InteractionIntent]: InteractionIntent[K] } = {
        kind: intent.kind,
        approve: clean(intent.approve, INTERACTION_LIMITS.optionLabel),
        reject: clean(intent.reject, INTERACTION_LIMITS.optionLabel),
        valid: intent.valid,
      };
      if (intent.remember) {
        out.remember = {
          approve: clean(intent.remember.approve, INTERACTION_LIMITS.optionLabel),
          reject: clean(intent.remember.reject, INTERACTION_LIMITS.optionLabel),
        };
      }
      if (intent.subject) {
        out.subject = {
          name: clean(intent.subject.name, INTERACTION_LIMITS.subject),
          ...(intent.subject.icon !== undefined ? { icon: clean(intent.subject.icon, INTERACTION_LIMITS.icon) } : {}),
        };
      }
      if (intent.callId !== undefined) out.callId = clean(intent.callId, INTERACTION_LIMITS.id);
      if (intent.display !== undefined) {
        try {
          const state: ScrubState = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false };
          out.display = sanitizeInteractionPayload(intent.display, (t) => this.scrubThrow(t), state);
          if (state.failed) failed = true;
        } catch {
          failed = true;
          out.display = SCRUB_FAILED_PAYLOAD;
        }
      }
      return out;
    };
    const out: InteractionQuestionItem[] = [];
    for (const question of questions.slice(0, INTERACTION_LIMITS.maxQuestions)) {
      const item: {
        id: string;
        question: string;
        detail?: string;
        header?: string;
        options?: { label: string; description?: string }[];
        multiSelect?: boolean;
        intent?: InteractionIntent;
      } = {
        id: clean(question.id, INTERACTION_LIMITS.id),
        question: clean(question.question, INTERACTION_LIMITS.question),
      };
      if (question.detail !== undefined) item.detail = clean(question.detail, INTERACTION_LIMITS.detail);
      if (question.header !== undefined) item.header = clean(question.header, INTERACTION_LIMITS.question);
      if (question.multiSelect === true) item.multiSelect = true;
      if (Array.isArray(question.options)) {
        item.options = question.options.slice(0, INTERACTION_LIMITS.maxOptions).map((option) => ({
          label: clean(option.label, INTERACTION_LIMITS.optionLabel),
          ...(option.description !== undefined
            ? { description: clean(option.description, INTERACTION_LIMITS.optionDescription) }
            : {}),
        }));
      }
      if (question.intent) item.intent = cleanIntent(question.intent);
      out.push(item);
    }
    return { questions: out, failed };
  }

  private preparePayload(raw: unknown): { value: unknown; failed: boolean } {
    try {
      let value: unknown = raw;
      if (this.scrubPayloadFn) {
        const injected = this.scrubPayloadFn(raw);
        if (injected === undefined || injected === null) return { value: SCRUB_FAILED_PAYLOAD, failed: true };
        value = injected;
      }
      const state: ScrubState = { remaining: INTERACTION_LIMITS.maxPayloadChars, failed: false };
      const sanitized = sanitizeInteractionPayload(value, (text) => this.scrubThrow(text), state);
      if (state.failed) return { value: SCRUB_FAILED_PAYLOAD, failed: true };
      return { value: sanitized, failed: false };
    } catch {
      return { value: SCRUB_FAILED_PAYLOAD, failed: true };
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Waterfall handlers                                                     */
  /* ---------------------------------------------------------------------- */

  async handleQuestion(request: QuestionRequestLike, next: () => Promise<unknown>): Promise<unknown> {
    if (this.disposed) throw makeUnavailableError('交互通道已释放');
    if (typeof next !== 'function') throw new TypeError('user-questions/request handler requires next()');
    // Binding: only a question raised by the CURRENT voice target session while
    // a call is active is bridged. Everything else (other sessions, no call) is
    // a pure pass-through so the normal DSH PC UI keeps working unchanged.
    const sessionId = agentSessionId(request?.agent);
    if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall()) return next();
    return this.race('question', request, next);
  }

  async handleApproval(request: ApprovalRequestLike, next: () => Promise<unknown>): Promise<unknown> {
    if (this.disposed) return 'unavailable';
    if (typeof next !== 'function') throw new TypeError('approval/request handler requires next()');
    const sessionId = agentSessionId(request?.agent);
    if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall()) return next();
    return this.race('approval', request, next);
  }

  private race(source: 'question' | 'approval', request: any, next: () => Promise<unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const agent = request?.agent;
      const sessionId = agentSessionId(agent);
      if (!this.isVoiceTargetSession(sessionId) || !this.hasActiveCall()) {
        // Binding changed between the handler check and here: pure pass-through.
        try {
          Promise.resolve(next()).then(resolve, reject);
        } catch (error) {
          reject(error);
        }
        return;
      }
      const rawQuestions = source === 'question' ? normalizeQuestions(request?.questions) : [];
      // C1: a user-questions request carrying an approval / plan-review intent is
      // approval-class, never an ordinary question answerable by MOSS or by
      // generic option selection.
      const intentQuestion = rawQuestions.find(
        (question) => question.intent?.kind === 'approval' || question.intent?.kind === 'plan-review',
      );
      const kind: 'question' | 'approval' = source === 'approval' || intentQuestion !== undefined ? 'approval' : 'question';
      const requestId = `${source === 'question' ? 'q' : 'a'}_${this.randomUUID()}`;
      // M10: toolName is shown on the remote card and spoken in the approval
      // hint; scrub + clamp it before it is stored anywhere.
      const rawToolName = typeof request?.toolName === 'string' ? request.toolName : undefined;
      let toolName: string | undefined;
      let toolNameScrubFailed = false;
      if (rawToolName !== undefined) {
        const scrubbedName = this.scrubStrict(rawToolName);
        toolNameScrubFailed = scrubbedName.failed;
        toolName = clampText(scrubbedName.text, INTERACTION_LIMITS.subject);
      }
      const rawPayload = source === 'question'
        ? { questions: request?.questions ?? [], ...(request?.wait !== undefined ? { wait: request.wait } : {}) }
        : {
            toolName: request?.toolName,
            callId: request?.callId,
            reason: request?.reason,
            ...(request?.displayReason !== undefined ? { displayReason: request.displayReason } : {}),
          };
      const sanitizedQuestions = this.sanitizeQuestions(rawQuestions);
      const preparedPayload = this.preparePayload(rawPayload);
      const scrubFailed = sanitizedQuestions.failed || preparedPayload.failed || toolNameScrubFailed;
      // Scrubbed + clamped payload (approval argument lookup enriches it later via upsert).
      let uiPayload: unknown = preparedPayload.value;
      const timed = request?.wait !== undefined && isRecord(request.wait) && request.wait.timed === true;
      const record: PendingRecord = {
        requestId,
        kind,
        source,
        sessionId,
        ...(toolName !== undefined ? { toolName } : {}),
        questions: rawQuestions,
        uiQuestions: sanitizedQuestions.questions,
        uiPayload,
        scrubFailed,
        createdAt: this.now(),
        timed,
        forwardedToMoss: false,
        announced: false,
        announcing: false,
        settled: false,
        removed: false,
        remoteState: 'pending',
        localRejected: false,
        revealed: false,
        resolvedNotified: false,
        resolve,
        reject,
      };
      if (kind === 'approval' && typeof request?.reason === 'string') {
        (record as { approvalOutcomeHint?: string }).approvalOutcomeHint = request.reason;
      }
      this.pending.set(requestId, record);
      this.waiting.add(record);

      const needsArgLookup = kind === 'approval' && source === 'approval'
        && typeof request?.callId === 'string' && typeof this.lookupToolArgumentsFn === 'function';
      if (!needsArgLookup) {
        record.revealed = true;
        this.emitNew(record);
      }

      // FR-08: approvals must show the original tool parameters. DSH omits
      // arguments from the waterfall event (callId links the PC card), so look
      // them up asynchronously; the FIRST onNew is delayed until this settles
      // (success or failure) so clients never lose the enriched first frame.
      // If a snapshot already showed the entry, the revealed push is an upsert
      // with the same requestId and the complete payload.
      if (needsArgLookup) {
        const callId = request.callId as string;
        void (async () => {
          let args: string | undefined;
          try {
            args = await this.lookupToolArgumentsFn!(sessionId, callId);
          } catch (error) {
            this.logger?.warn?.('dsh-moss-concertante: tool-argument lookup failed', error);
          }
          if (record.settled || record.removed) return;
          if (typeof args === 'string' && args.length > 0 && isRecord(record.uiPayload)) {
            const scrub = this.scrubStrict(args);
            if (scrub.failed) {
              record.scrubFailed = true;
            } else {
              const clampedArgs = clampText(scrub.text, INTERACTION_LIMITS.toolArguments);
              record.uiPayload = { ...(record.uiPayload as Record<string, unknown>), toolArguments: clampedArgs };
            }
          }
          record.revealed = true;
          // M8: async re-push only while the request is still bound to the live call.
          if (this.isBound(record)) this.emitNew(record);
          this.emitPendingChanged();
        })();
      }

      // --- local (DSH owner UI / Remote waterfall) branch; next() is called exactly once.
      // M8: hand next() an owned branch signal so a remote/MOSS win can abort the
      // native PC card through DSH's own cancel path. Patching the borrowed
      // request is guarded: frozen/non-writable objects fall back to no patch.
      const upstreamSignal: AbortSignal | undefined = request?.signal;
      const branch = ownBranchSignal(upstreamSignal);
      record.abortBranch = (reason?: unknown) => branch.abort(reason);
      record.disposeBranch = () => branch.dispose();
      try {
        if (request !== null && typeof request === 'object') {
          const descriptor = Object.getOwnPropertyDescriptor(request, 'signal');
          let canAssign = false;
          if (descriptor === undefined) canAssign = Object.isExtensible(request);
          else if ('value' in descriptor) canAssign = descriptor.writable === true;
          else canAssign = typeof descriptor.set === 'function';
          if (canAssign) {
            try {
              (request as { signal?: AbortSignal }).signal = branch.signal;
            } catch {
              /* fall back to unpatched request */
            }
          }
        }
      } catch {
        /* fall back to unpatched request */
      }
      let local: Promise<unknown>;
      try {
        local = Promise.resolve(next());
      } catch (error) {
        local = Promise.reject(error);
      }
      local.then(
        (value) => this.onLocalFulfilled(record, value),
        (error) => this.onLocalRejected(record, error),
      );

      // --- signal lifetime (the original upstream signal drives cancellation)
      if (upstreamSignal && typeof upstreamSignal.addEventListener === 'function') {
        if (upstreamSignal.aborted) {
          this.onCancelled(record, upstreamSignal.reason);
          return;
        }
        const onAbort = (): void => this.onCancelled(record, upstreamSignal.reason);
        upstreamSignal.addEventListener('abort', onAbort, { once: true });
        record.detachSignal = () => upstreamSignal.removeEventListener('abort', onAbort);
      }

      // --- remote timeout
      if (this.timeoutMs > 0) {
        const handle = this.timers.setTimeout(() => this.onRemoteTimeout(record), this.timeoutMs);
        record.timer = handle;
      }

      // --- announce to MOSS (question: original text + options; approval: hint only)
      this.announce(record, request);
      this.emitPendingChanged();
    });
  }

  private announce(record: PendingRecord, request: any): void {
    // Only announce for the still-bound current voice target (an external
    // session's request must never be spoken to MOSS).
    if (!this.isVoiceTargetSession(record.sessionId) || !this.hasActiveCall()) return;
    // M1: scrub failure is fail-closed — never speak a partially scrubbed payload.
    if (record.scrubFailed) return;
    let result: boolean | void | Promise<boolean | void>;
    try {
      if (record.kind === 'question') {
        const fn = this.announceQuestionFn;
        if (typeof fn !== 'function') return;
        result = fn({
          requestId: record.requestId,
          sessionId: record.sessionId,
          questions: record.uiQuestions,
          ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
        });
      } else {
        const fn = this.announceApprovalFn;
        if (typeof fn !== 'function') return;
        const payload = isRecord(record.uiPayload) ? record.uiPayload : undefined;
        const reason = payload !== undefined && typeof payload.reason === 'string' && payload.reason.length > 0
          ? payload.reason
          : (typeof request?.reason === 'string' && request.reason.length > 0 ? this.scrubStrict(request.reason).text.slice(0, INTERACTION_LIMITS.reason) : undefined);
        const intent = record.kind === 'approval' ? record.uiQuestions.find((q) => q.intent)?.intent : undefined;
        result = fn({
          requestId: record.requestId,
          sessionId: record.sessionId,
          ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(intent !== undefined ? { intent: intent.kind } : {}),
          ...(intent?.subject?.name !== undefined ? { subjectName: intent.subject.name } : {}),
        });
      }
    } catch (error) {
      this.logger?.warn?.('dsh-moss-concertante: announcing an interaction to MOSS failed', error);
      return;
    }
    // H1/L2: `announced` records that the concrete notice was really accepted
    // by the voice path. A synchronous `true` marks it immediately; a
    // Promise-returning callback (the Host's priority notice path resolves
    // only after the Outbox append succeeded, L2) is tracked through
    // `announcing` (still announceable while in flight) and only marks the
    // record announced once it resolves to exactly `true`. `false`,
    // `undefined`, a throw, a rejection or a Promise resolving non-true leave
    // the record NOT announced, which keeps the generic waiting_user hint /
    // the Host's replay as the fallback.
    if (result === true) {
      this.markAnnounced(record);
      return;
    }
    const pending = result as Promise<boolean | void> | undefined;
    if (pending !== undefined && pending !== null && typeof (pending as { then?: unknown }).then === 'function') {
      record.announcing = true;
      // The record became announceable before the announce call (see
      // hasAnnounceablePending): let listeners observe that transition.
      this.emitPendingChanged();
      Promise.resolve(pending).then(
        (accepted) => {
          record.announcing = false;
          if (accepted === true) this.markAnnounced(record);
          // L2: notify listeners either way. On failure the Host can replay
          // the generic waiting_user hint it suppressed while this notice was
          // still in flight; on success the state refresh is harmless.
          this.emitPendingChanged();
        },
        (error) => {
          record.announcing = false;
          this.logger?.warn?.('dsh-moss-concertante: announcing an interaction to MOSS failed', error);
          this.emitPendingChanged();
        },
      );
    }
  }

  /**
   * Record that the concrete spoken notice for this request was accepted.
   * Only then may `hasAnnounceablePending` suppress the generic executor
   * waiting_user hint for this session.
   */
  private markAnnounced(record: PendingRecord): void {
    record.announcing = false;
    record.announced = true;
    if (record.kind === 'question' && !record.settled && !record.removed && this.isBound(record)) {
      record.forwardedToMoss = true;
      this.emitPendingChanged();
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Branch transitions                                                     */
  /* ---------------------------------------------------------------------- */

  private onLocalFulfilled(record: PendingRecord, value: unknown): void {
    if (record.settled) return; // remote already won: late local answer is ignored
    if (record.source === 'approval') {
      // Legacy approval/request waterfall: closed outcome vocabulary.
      const outcome: ApprovalOutcome =
        typeof value === 'string' && (APPROVAL_OUTCOMES as readonly string[]).includes(value)
          ? (value as ApprovalOutcome)
          : 'unavailable';
      this.settle(record, 'local', outcome);
      return;
    }
    // user-questions waterfall (ordinary question or intent-based approval/plan review):
    // the value must be the DSH `{answers:[...]}` shape validated by the unified schema.
    const localAnswers = isRecord(value) ? value.answers : undefined;
    const normalized = validateInteractionAnswers(record.questions, localAnswers, { allowSkip: record.timed });
    if (!normalized.ok) {
      // A malformed local answer must not be submitted; treat like a local failure.
      this.onLocalRejected(record, new Error(`本地提问应答格式无效：${normalized.reason}`));
      return;
    }
    this.settle(record, 'local', { answers: normalized.answers });
  }

  private onLocalRejected(record: PendingRecord, error: unknown): void {
    if (record.settled) return;
    record.localRejected = true;
    record.localRejectedError = error;
    if (record.remoteState === 'failed') {
      // Remote already expired: no branch can answer any more -> final fail-closed state.
      this.settleFailure(record, error, 'timeout');
    }
    // Otherwise the phone branch may still answer; keep waiting for it.
  }

  private onRemoteTimeout(record: PendingRecord): void {
    if (record.settled || record.remoteState !== 'pending') return;
    record.timer = undefined;
    record.remoteState = 'failed';
    // M9: the remote can no longer answer, but while the PC branch is still
    // pending this is NOT a final state: keep the entry listed as
    // `waitingForLocal`, do not emit a resolved notice yet. Late phone/MOSS
    // answers are rejected because remoteState !== 'pending'.
    if (record.localRejected) {
      this.settleFailure(record, record.localRejectedError, 'timeout');
      return;
    }
    this.emitPendingChanged();
  }

  private onCancelled(record: PendingRecord, reason: unknown): void {
    if (record.settled) return;
    record.settled = true;
    this.abortBranch(record, reason);
    this.cleanup(record);
    this.pending.delete(record.requestId);
    this.emitPendingChanged();
    this.emitResolved(record, 'cancelled');
    if (record.source === 'approval') {
      record.resolve('cancelled');
    } else {
      record.reject(reason !== undefined && reason !== null ? reason : abortError(undefined, '交互请求已取消'));
    }
  }

  /** Remote branch answered (phone RPC or MOSS tool). */
  private resolveRemote(record: PendingRecord, value: unknown, winner: 'remote' | 'moss'): boolean {
    if (record.settled || record.remoteState !== 'pending') return false;
    record.remoteState = 'answered';
    this.settle(record, winner, value);
    return true;
  }

  /**
   * First answer wins: remove pending, abort the losing PC branch's signal
   * (native PC card closes via DSH's own cancel path), notify the other side
   * exactly once, resolve the waterfall promise.
   */
  private settle(record: PendingRecord, winner: 'local' | 'remote' | 'moss', value: unknown): void {
    if (record.settled) return;
    record.settled = true;
    if (winner !== 'local') {
      this.abortBranch(record, new Error(winner === 'moss' ? 'handled by MOSS' : 'handled by phone'));
    }
    this.cleanup(record);
    this.pending.delete(record.requestId);
    this.emitPendingChanged();
    this.emitResolved(record, winner);
    record.resolve(value);
  }

  /** No answer available anywhere: approval/request fails closed as 'unavailable', user-questions reject. */
  private settleFailure(record: PendingRecord, error: unknown, winner: 'cancelled' | 'timeout' = 'cancelled'): void {
    if (record.settled) return;
    record.settled = true;
    this.abortBranch(record, error);
    this.cleanup(record);
    this.pending.delete(record.requestId);
    this.emitPendingChanged();
    this.emitResolved(record, winner);
    if (record.source === 'approval') {
      record.resolve('unavailable');
    } else {
      record.reject(error instanceof Error ? error : makeUnavailableError('交互请求无法回答'));
    }
  }

  private abortBranch(record: PendingRecord, reason: unknown): void {
    const abort = record.abortBranch;
    record.abortBranch = undefined;
    if (!abort) return;
    try {
      abort(reason);
    } catch {
      /* a branch abort failure must never affect the settled race */
    }
  }

  private cleanup(record: PendingRecord): void {
    this.waiting.delete(record);
    if (record.timer !== undefined) {
      try {
        this.timers.clearTimeout(record.timer);
      } catch {
        /* ignore */
      }
      record.timer = undefined;
    }
    if (record.detachSignal) {
      try {
        record.detachSignal();
      } catch {
        /* ignore */
      }
      record.detachSignal = undefined;
    }
    const disposeBranch = record.disposeBranch;
    record.disposeBranch = undefined;
    if (disposeBranch) {
      try {
        disposeBranch();
      } catch {
        /* ignore */
      }
    }
  }

  /** Resolved notice is emitted at most once, only when the request reaches a final state. */
  private emitResolved(record: PendingRecord, winner: ResolvedNotice['winner']): void {
    if (record.resolvedNotified) return;
    record.resolvedNotified = true;
    if (!this.notifyResolvedFn) return;
    try {
      this.notifyResolvedFn({
        requestId: record.requestId,
        sessionId: record.sessionId,
        kind: record.kind,
        winner,
      });
    } catch (error) {
      this.logger?.warn?.('dsh-moss-concertante: notifyResolved callback failed', error);
    }
  }

  private emitPendingChanged(): void {
    if (!this.onPendingChanged) return;
    try {
      this.onPendingChanged();
    } catch {
      /* listener failures never affect the bridge */
    }
  }

  private emitNew(record: PendingRecord): void {
    if (!this.onNewFn) return;
    if (record.settled || record.removed || !record.revealed) return;
    // M8: never push a request to the phone after the target switched or the call ended.
    if (!this.isBound(record)) return;
    try {
      this.onNewFn(this.toUi(record));
    } catch (error) {
      this.logger?.warn?.('dsh-moss-concertante: interaction-new callback failed', error);
    }
  }

  private toUi(record: PendingRecord): UiPendingInteraction {
    const intent = record.kind === 'approval'
      ? record.uiQuestions.find((question) => question.intent !== undefined)?.intent
      : undefined;
    const entry: {
      requestId: string;
      kind: 'question' | 'approval';
      sessionId: string;
      toolName?: string;
      payload: unknown;
      questions: readonly InteractionQuestionItem[];
      forwardedToMoss: boolean;
      createdAt: number;
      intent?: InteractionIntent;
      waitingForLocal?: boolean;
    } = {
      requestId: record.requestId,
      kind: record.kind,
      sessionId: record.sessionId,
      payload: record.uiPayload,
      questions: record.uiQuestions,
      forwardedToMoss: record.forwardedToMoss,
      createdAt: record.createdAt,
    };
    if (record.toolName !== undefined) entry.toolName = record.toolName;
    if (intent !== undefined) entry.intent = intent;
    if (record.remoteState === 'failed') entry.waitingForLocal = true;
    return entry;
  }

  /* ---------------------------------------------------------------------- */
  /* QuestionResolutionPort + RPC answers                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Pending interactions visible to the foreground answer tool: only ordinary
   * questions that were actually announced to (and accepted by) MOSS.
   */
  pendingInteractions(): readonly PendingVoiceInteraction[] {
    const out: PendingVoiceInteraction[] = [];
    for (const record of this.pending.values()) {
      if (record.kind !== 'question' || record.settled || record.removed) continue;
      if (record.forwardedToMoss !== true) continue;
      if (record.remoteState !== 'pending') continue;
      // Re-check the binding: a request whose session stopped being the voice
      // target is no longer answerable through MOSS.
      if (!this.isBound(record)) continue;
      const entry: {
        requestId: string;
        kind: 'question';
        sessionId?: string;
        toolName?: string;
        questions: readonly InteractionQuestionItem[];
        forwardedToMoss: boolean;
        createdAt?: number;
      } = {
        requestId: record.requestId,
        kind: 'question',
        questions: record.uiQuestions,
        forwardedToMoss: true,
        createdAt: record.createdAt,
      };
      if (record.sessionId) entry.sessionId = record.sessionId;
      if (record.toolName !== undefined) entry.toolName = record.toolName;
      out.push(entry);
    }
    return out;
  }

  /**
   * Pending approval-class interactions exposed read-only (task view / answer
   * tool diagnostics). Approvals are NEVER answerable through MOSS: they stay
   * out of `pendingInteractions()`, `resolveQuestion()` rejects them, and this
   * method only reports the request id, tool name and scrubbed original
   * questions/options for records still bound to the live voice target.
   * `forwardedToMoss` is true only after the approval hint was really accepted.
   */
  pendingApprovals(): readonly PendingVoiceInteraction[] {
    const out: PendingVoiceInteraction[] = [];
    for (const record of this.pending.values()) {
      if (record.kind !== 'approval' || record.settled || record.removed) continue;
      if (record.remoteState !== 'pending' && !(record.remoteState === 'failed' && !record.localRejected)) continue;
      if (!this.isBound(record)) continue;
      const entry: {
        requestId: string;
        kind: 'approval';
        sessionId?: string;
        toolName?: string;
        questions: readonly InteractionQuestionItem[];
        forwardedToMoss: boolean;
        createdAt?: number;
      } = {
        requestId: record.requestId,
        kind: 'approval',
        questions: record.uiQuestions,
        forwardedToMoss: record.announced === true,
        createdAt: record.createdAt,
      };
      if (record.sessionId) entry.sessionId = record.sessionId;
      if (record.toolName !== undefined) entry.toolName = record.toolName;
      out.push(entry);
    }
    return out;
  }

  /**
   * Map answers validated against the scrubbed/clamped UI questions back onto
   * the ORIGINAL option labels by position. Custom text is passed through
   * unchanged (it is the user's answer, returned locally to DSH).
   */
  private mapUiAnswersToOriginal(record: PendingRecord, answers: readonly QuestionAnswerItem[]): QuestionAnswerItem[] | null {
    const indexById = new Map<string, number>();
    record.uiQuestions.forEach((question, index) => indexById.set(question.id, index));
    const mapped: QuestionAnswerItem[] = [];
    for (const answer of answers) {
      const index = indexById.get(answer.id);
      if (index === undefined) return null;
      const original = record.questions[index];
      const ui = record.uiQuestions[index];
      if (!original || !ui) return null;
      const uiLabels = (ui.options ?? []).map((option) => option.label);
      const originalLabels = (original.options ?? []).map((option) => option.label);
      const selected: string[] = [];
      for (const label of answer.selected) {
        const position = uiLabels.indexOf(label);
        if (position < 0) return null;
        const originalLabel = originalLabels[position];
        if (typeof originalLabel !== 'string') return null;
        selected.push(originalLabel);
      }
      mapped.push({
        id: original.id,
        selected,
        ...(answer.custom !== undefined ? { custom: answer.custom } : {}),
      });
    }
    return mapped;
  }

  /**
   * Resolve a still-pending, already-forwarded ordinary question with
   * schema-validated answers. False for unknown / not-forwarded / approval /
   * approval-class intent questions / already-settled / remote-expired requests.
   */
  resolveQuestion(requestId: string, answers: readonly QuestionAnswerItem[]): boolean {
    if (this.disposed) return false;
    if (typeof requestId !== 'string' || requestId.length === 0) return false;
    const record = this.pending.get(requestId);
    if (!record || record.kind !== 'question' || record.settled || record.removed) return false;
    if (record.forwardedToMoss !== true) return false;
    if (record.remoteState !== 'pending') return false;
    // Second binding check at resolution time: the very same predicate (current
    // voice target + whitelisted + active call) must still hold.
    if (!this.isBound(record)) return false;
    const validation = validateInteractionAnswers(record.uiQuestions, answers, { allowSkip: record.timed });
    if (!validation.ok) return false;
    const mapped = this.mapUiAnswersToOriginal(record, validation.answers);
    if (mapped === null) return false;
    return this.resolveRemote(record, { answers: mapped }, 'moss');
  }

  /**
   * All pending interactions (ordinary questions + approval-class requests +
   * legacy approvals) for the PC/phone UI, with scrubbed original payload.
   * A request whose call ended / target switched is hidden; a request whose
   * remote branch expired but whose PC branch is still pending stays listed
   * with `waitingForLocal: true` (it cannot be answered remotely any more).
   */
  pendingForUi(): UiPendingInteraction[] {
    const out: UiPendingInteraction[] = [];
    for (const record of this.pending.values()) {
      if (record.settled || record.removed) continue;
      if (!this.isBound(record)) continue;
      if (record.remoteState === 'pending' || (record.remoteState === 'failed' && !record.localRejected)) {
        out.push(this.toUi(record));
      }
    }
    return out;
  }

  /**
   * True when the interaction bridge really announced a specific
   * approval/question notice for this session and that notice is still live:
   * the record is unsettled, not removed, scrubbed successfully, bound to the
   * live voice target, carries an interactive kind AND its own announcement
   * was accepted (`announced`, H1/L2) or is still being persisted
   * (`announcing`, L2: the concrete notice is in flight and must not be raced
   * by the generic hint). A record whose concrete notice was
   * never accepted (no active run, missing/failing announce callback, throw,
   * rejection) is NOT announceable, so the Host keeps the executor's generic
   * waiting_user hint as the fallback instead of suppressing it for a notice
   * the user never heard. A request whose remote branch expired but whose PC
   * branch is still pending remains announceable.
   */
  hasAnnounceablePending(sessionId: string): boolean {
    if (this.disposed) return false;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    for (const record of this.pending.values()) {
      if (record.settled || record.removed || record.scrubFailed) continue;
      if (record.sessionId !== sessionId) continue;
      if (record.kind !== 'approval' && record.kind !== 'question') continue;
      if (record.announced !== true && record.announcing !== true) continue;
      if (!this.isBound(record)) continue;
      return true;
    }
    return false;
  }

  /**
   * True while this session still has any unsettled record in the bridge's
   * pending map. Unlike {@link pendingForUi} / {@link hasAnnounceablePending}
   * this applies NO binding, remote-state or scrub filter: after one approval
   * is answered, a second pending approval/question of the same session must
   * keep a waiting_user status; only an empty pending map allows the Host to
   * flip the active task back to running immediately.
   */
  hasPendingForSession(sessionId: string): boolean {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    for (const record of this.pending.values()) {
      if (record.settled || record.removed) continue;
      if (record.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Answer a pending interaction from the phone/PC UI (`interaction.answer`).
   *  - ordinary questions need schema-valid `answers`;
   *  - legacy approval/request needs a closed `outcome` other than 'unavailable';
   *  - intent approvals / plan review accept ONLY fixed decisions:
   *    `{decision: 'approve'|'reject'|'remember-approve'|'remember-reject'}` or
   *    `{outcome: 'allowed-once'|'rejected', remember?: boolean}`. Generic
   *    `answers` (e.g. selecting the raw "Always allow" label) are rejected.
   * Returns `{accepted:false, reason}` for invalid/unbound/stale answers.
   */
  answer(
    requestId: string,
    payload: InteractionAnswerPayload,
  ): { accepted: boolean; reason?: string } {
    if (this.disposed) return { accepted: false, reason: 'disposed' };
    if (typeof requestId !== 'string' || requestId.length === 0) return { accepted: false, reason: 'invalid-request-id' };
    const record = this.pending.get(requestId);
    if (!record || record.settled || record.removed) return { accepted: false, reason: 'not-pending' };
    if (record.remoteState !== 'pending') return { accepted: false, reason: 'not-pending' };
    // M8: target switched / call ended → old requests are not answerable remotely.
    if (!this.isBound(record)) return { accepted: false, reason: 'unbound' };
    if (record.kind === 'question') {
      const validation = validateInteractionAnswers(record.uiQuestions, payload?.answers, { allowSkip: record.timed });
      if (!validation.ok) return { accepted: false, reason: validation.reason };
      const mapped = this.mapUiAnswersToOriginal(record, validation.answers);
      if (mapped === null) return { accepted: false, reason: 'invalid-answer' };
      const accepted = this.resolveRemote(record, { answers: mapped }, 'remote');
      return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
    }
    if (record.source === 'approval') {
      const outcome = payload?.outcome;
      if (outcome !== 'allowed-once' && outcome !== 'rejected' && outcome !== 'cancelled') {
        return { accepted: false, reason: 'invalid-outcome' };
      }
      const accepted = this.resolveRemote(record, outcome, 'remote');
      return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
    }
    // Intent-based approval / plan review: fixed semantics only, mapped to the
    // ORIGINAL option labels. A raw answers payload never grants anything.
    const decision = normalizeIntentDecision(payload);
    if (decision === null) {
      const onlyAnswers = isRecord(payload) && payload.answers !== undefined && payload.outcome === undefined && payload.decision === undefined;
      return { accepted: false, reason: onlyAnswers ? 'approval-required' : 'invalid-decision' };
    }
    const question = record.questions[0];
    const intent = question?.intent;
    if (record.questions.length !== 1 || !question || !intent || intent.valid !== true) {
      return { accepted: false, reason: 'invalid-intent' };
    }
    let label: string | undefined;
    if (decision === 'approve') label = intent.approve;
    else if (decision === 'reject') label = intent.reject;
    else if (decision === 'remember-approve') label = intent.remember?.approve;
    else if (decision === 'remember-reject') label = intent.remember?.reject;
    if (typeof label !== 'string' || label.length === 0) return { accepted: false, reason: 'invalid-decision' };
    const offered = (question.options ?? []).some((option) => option.label === label);
    if (!offered) return { accepted: false, reason: 'invalid-intent' };
    const value = { answers: [{ id: question.id, selected: [label] }] };
    const accepted = this.resolveRemote(record, value, 'remote');
    return accepted ? { accepted: true } : { accepted: false, reason: 'not-pending' };
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                              */
  /* ---------------------------------------------------------------------- */

  /** Number of pending waterfall races (tests/diagnostics). */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Requests whose remote branch expired but whose PC branch is still pending (diagnostics). */
  waitingForLocalCount(): number {
    let count = 0;
    for (const record of this.pending.values()) {
      if (!record.settled && !record.removed && record.remoteState === 'failed') count += 1;
    }
    return count;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const dispose of this.disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    this.registered = false;
    const records = [...this.waiting];
    this.pending.clear();
    this.waiting.clear();
    for (const record of records) {
      if (record.settled) continue;
      record.settled = true;
      const reason = makeUnavailableError('交互桥已释放，请求已取消');
      this.abortBranch(record, reason);
      this.cleanup(record);
      this.emitResolved(record, 'disposed');
      if (record.source === 'approval') {
        try {
          record.resolve('unavailable');
        } catch {
          /* ignore */
        }
      } else {
        try {
          record.reject(reason);
        } catch {
          /* ignore */
        }
      }
    }
    this.emitPendingChanged();
  }
}
