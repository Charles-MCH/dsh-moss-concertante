/**
 * Durable-event attribution for one voice task.
 *
 * The executor never treats `wait.output` (or any text alone) as the result.
 * A `TurnTracker` is bound to the task's requestId and folds the session's
 * observed events:
 *  - `turn/start{turn}` opens a turn; `user/message` carries no turn field and
 *    is attributed to the currently open turn;
 *  - `user/message.data.source.rpcId === requestId` locates our turn T;
 *  - the Cordis `agent/inbox/claimed` signal ({agent,message,turn}) confirms T;
 *  - `assistant/message` carries explicit `turn`. DSH appends one message per
 *    model step, so a message whose `message.content` contains a `tool-call`
 *    block is intermediate narration/tool invocation, never a final or
 *    partial result. Only a trailing (after the last tool-call message),
 *    tool-call-free, complete non-interrupted text — or the `interrupted:true`
 *    truncated text of such a trailing message — can become a result;
 *  - any other human/agent/steer input inside T is still recognised and
 *    recorded as a foreign source. Ownership conflicts / unverified input stay
 *    hard `ambiguous`, and a foreign turn that did not complete normally with a
 *    final text stays `ambiguous` too. Only a normally `completed` foreign turn
 *    that produced a final text is downgraded: its result is delivered with a
 *    soft attribution warning (`RESULT_ATTRIBUTION_WARNING`) instead of being
 *    withheld.
 */
import type { SessionEvent } from '../sessions/ports.js';
import type { ExecutorResult } from './ports.js';

export interface TurnClaimRecord {
  readonly agent: object;
  readonly message: { readonly source?: { readonly rpcId?: string } & Record<string, unknown> } | undefined;
  readonly turn: number;
}

export interface TurnEndInfo {
  readonly kind: string;
  readonly causeKind?: string;
  readonly detail?: string;
}

export interface AssistantEntry {
  readonly seq: number;
  readonly text: string;
  readonly interrupted: boolean;
  /** True when `message.content` contains a `tool-call` block (intermediate step). */
  readonly toolCall: boolean;
}

export interface TurnState {
  readonly turn: number;
  started: boolean;
  claimed: boolean;
  ended: boolean;
  end?: TurnEndInfo;
  ownMessageSeen: boolean;
  /**
   * True when our own input was attributed to a turn whose `turn/start` the
   * tracker never observed (the turn was already open when the subscription
   * became ready and its baseline history could not be read). Fail closed.
   */
  unverifiedInput: boolean;
  readonly foreign: string[];
  readonly assistants: AssistantEntry[];
}

export interface AttributionFacts {
  readonly turn: number;
  readonly locatedByClaim: boolean;
  readonly locatedByUserMessage: boolean;
  readonly conflict: boolean;
  readonly ended: boolean;
  readonly endKind?: string;
  readonly endCauseKind?: string;
  readonly endDetail?: string;
  readonly foreignSources: readonly string[];
  readonly ownMessageSeen: boolean;
  /** Our input landed in a turn whose history/start we could not observe. */
  readonly inputUnverified?: boolean;
  readonly hasAssistant: boolean;
  readonly lastAssistantInterrupted: boolean;
  /** Present only when the final assistant message is complete and has text. */
  readonly finalText?: string;
  /** Last complete (non-interrupted) assistant text, even if a later message was interrupted. */
  readonly lastCompleteText?: string;
  /** Last assistant text of any kind (complete or interrupted), for partial outcomes. */
  readonly partialText?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Hard code-point bound for any result text returned by the executor. */
export const MAX_RESULT_CHARS = 20_000;
/** Hard code-point bound for any uncertainty/explanation returned by the executor. */
export const MAX_UNCERTAINTY_CHARS = 4_000;
/**
 * Soft warning attached to a completed result when the task's turn also saw
 * foreign input. The result is still delivered (downgrade, not block); the
 * warning must precede the result in the final commentary text.
 */
export const RESULT_ATTRIBUTION_WARNING = '注意：任务运行期间检测到本任务之外的输入，以下结果可能包含归属不确定的文本。';

/** Clamp text to at most `max` Unicode code points (never splits a surrogate pair). */
export function clampCodePoints(text: string, max: number): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (!Number.isFinite(max) || max <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('')}…`;
}

/** Bound a complete/partial result text. */
export function clampResultText(text: string): string {
  return clampCodePoints(text, MAX_RESULT_CHARS);
}

/** Bound any executor outcome (result, uncertainty, warning and sources) to fixed code-point limits. */
export function boundOutcome<T extends ExecutorResult>(outcome: T): T {
  const bounded: {
    status: T['status'];
    result?: string;
    uncertainty?: string;
    attributionWarning?: string;
    attributionSources?: string[];
  } = { status: outcome.status };
  if (outcome.result !== undefined) bounded.result = clampCodePoints(outcome.result, MAX_RESULT_CHARS);
  if (outcome.uncertainty !== undefined) bounded.uncertainty = clampCodePoints(outcome.uncertainty, MAX_UNCERTAINTY_CHARS);
  if (outcome.attributionWarning !== undefined) {
    bounded.attributionWarning = clampCodePoints(outcome.attributionWarning, MAX_UNCERTAINTY_CHARS);
  }
  if (Array.isArray(outcome.attributionSources)) {
    bounded.attributionSources = outcome.attributionSources
      .slice(0, 64)
      .map((source) => clampCodePoints(typeof source === 'string' ? source : String(source), 200));
  }
  return bounded as T;
}

/** True when any content block of an assistant message is a `tool-call`. */
export function contentHasToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call') return true;
  }
  return false;
}

/** Extract only model-facing text blocks from a message's content. */
export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) parts.push(b.text);
  }
  return clampCodePoints(parts.join('\n').trim(), MAX_RESULT_CHARS);
}

/** Text + tool-call flag of one `assistant/message` event's `data.message.content`. */
export function extractAssistantContent(eventData: unknown): { readonly text: string; readonly toolCall: boolean } {
  const data = asRecord(eventData);
  const message = asRecord(data.message);
  const content = message.content !== undefined ? message.content : data.content;
  if (content !== undefined) {
    return { text: extractTextFromContent(content), toolCall: contentHasToolCall(content) };
  }
  // Tolerate a simpler payload shape used by lightweight fakes.
  if (typeof data.text === 'string') return { text: clampCodePoints(data.text.trim(), MAX_RESULT_CHARS), toolCall: false };
  return { text: '', toolCall: false };
}

/** Text of one `assistant/message` event's `data.message.content`. */
export function extractAssistantTextData(eventData: unknown): string {
  return extractAssistantContent(eventData).text;
}

/**
 * Dedicated source kind for a mid-turn user supplement delivered by the
 * foreground `dsh_task_update` tool. A `user/message` carrying this kind
 * belongs to the task whose turn is already open, so it is neither foreign
 * input nor a second claim. It is also declared in the DSH `MessageSourceMap`
 * extension vocabulary at runtime (unknown kinds simply fall through).
 */
export const VOICE_UPDATE_SOURCE_KIND = 'concertante-voice-update';

/**
 * Allowlist of harness-injected context sources (DSH `MessageSourceMap`
 * producers declared by the rc.4 plugins). These are not human/agent input
 * and therefore do not contaminate turn ownership.
 *
 * This is deliberately an ALLOWLIST: `MessageSourceMap` is merge-extensible,
 * so an unknown `source.kind` must be treated as foreign input (fail closed)
 * rather than silently trusted as harness context.
 */
export const INTERNAL_CONTEXT_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'action-cards',
  'agent-instructions',
  'compact-checkpoint',
  'cordis-host-runner',
  'cua-activity',
  'cua-held-inputs',
  'cua-inputs-released',
  'dsh-session-title-llm',
  'hooks-claude-code',
  'hooks-codex',
  'latest-reminder',
  'model-selection',
  'plan-mode',
  'plugin-reference',
  'ptc-mode',
  'repeat-tool-reminder',
  'runtime-context',
  'session-auto-resume',
  'session-reference',
  'skill-catalog',
  'subagent-settled',
  'time-context',
  'timeline-priority',
  'tmux-context',
  'todo-reminder',
  'tool-goal',
  'tool-jobs',
  'tool-registry',
  'user-approval',
  'working-directory',
  'goal',
  // Voice foreground task supplement (dsh_task_update) — own-task input, not foreign.
  VOICE_UPDATE_SOURCE_KIND,
  // Development-time name of the same kind (renamed before the first release);
  // kept so any session that already recorded it stays own-task context.
  'moss-voice-update',
]);

/**
 * True only for this task's own admitted prompt: a `user`-kind source that
 * carries exactly our requestId and is not a relay. Harness-injected context
 * or another producer that happens to carry an rpcId are NOT own input.
 */
export function isOwnUserSource(source: unknown, requestId: string): boolean {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return false;
  const s = source as { rpcId?: unknown; kind?: unknown; form?: unknown };
  return (
    typeof requestId === 'string' &&
    requestId.length > 0 &&
    s.kind === 'user' &&
    s.form !== 'relay' &&
    typeof s.rpcId === 'string' &&
    s.rpcId === requestId
  );
}

/**
 * True when a `user/message` source inside turn T is input not belonging to
 * this task: a different rpcId (human prompt/steer), a human-authored message
 * without rpcId, another agent's relay/team message, any unknown producer
 * kind (allowlist), or a relay form. Known harness-injected context kinds are
 * not foreign input.
 */
export function isForeignUserSource(source: unknown, requestId: string): boolean {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return true;
  const s = source as { rpcId?: unknown; kind?: unknown; form?: unknown };
  if (isOwnUserSource(source, requestId)) return false;
  // A non-own source carrying an rpcId is another prompt/retry/relay input.
  if (typeof s.rpcId === 'string' && s.rpcId.length > 0) return true;
  if (s.form === 'relay') return true;
  if (typeof s.kind !== 'string' || s.kind.length === 0) return true;
  return !INTERNAL_CONTEXT_SOURCE_KINDS.has(s.kind);
}

function describeForeignSource(source: Record<string, unknown>): string {
  const kind = typeof source.kind === 'string' && source.kind.length > 0 ? source.kind : 'unknown';
  const rpcId = typeof source.rpcId === 'string' && source.rpcId.length > 0 ? source.rpcId : undefined;
  if (rpcId === undefined) return kind;
  const short = rpcId.length > 28 ? `${rpcId.slice(0, 28)}…` : rpcId;
  return `${kind}(rpcId=${short})`;
}

function parseTurnEnd(reason: unknown): TurnEndInfo {
  const r = asRecord(reason);
  const kind = typeof r.kind === 'string' ? r.kind : 'unknown';
  if (kind === 'aborted') {
    const cause = asRecord(r.reason);
    const causeKind = typeof cause.kind === 'string' ? cause.kind : 'unknown';
    const extra = typeof cause.reason === 'string' && cause.reason.length > 0 ? `: ${cause.reason}` : '';
    return { kind, causeKind, detail: `${causeKind}${extra}` };
  }
  if (kind === 'error') {
    const err = asRecord(r.error);
    const code = typeof err.code === 'string' && err.code.length > 0 ? err.code : undefined;
    const message = typeof err.message === 'string' && err.message.length > 0 ? err.message : undefined;
    let detail = 'error';
    if (message && code) detail = `[${code}] ${message}`;
    else if (message) detail = message;
    else if (code) detail = code;
    return { kind, detail };
  }
  return { kind };
}

export interface ClaimRecordResult {
  readonly matched: boolean;
  readonly turn?: number;
}

/** Per-task fold of observed session events plus the claim signal. */
export class TurnTracker {
  readonly turns = new Map<number, TurnState>();
  readonly openTurns: number[] = [];
  /** Turns whose `user/message.source.rpcId === requestId` was observed. */
  readonly ownMessageTurns: number[] = [];
  claimedTurn?: number;
  claimAgent?: object;
  claimConflict = false;
  orphanOwnMessages = 0;
  /** Highest processed event seq; -1 matches DSH's empty-session cursor. */
  lastSeq = -1;
  private readonly listeners = new Set<() => void>();
  private readonly eventWaiters = new Set<(event: SessionEvent) => void>();
  /** Durable seq already folded (live frames and baseline history overlap idempotently). */
  private readonly seenSeqs = new Set<number>();

  readonly requestId: string;

  constructor(requestId: string) {
    this.requestId = requestId;
  }

  private ensure(turn: number): TurnState {
    let state = this.turns.get(turn);
    if (!state) {
      state = {
        turn,
        started: false,
        claimed: false,
        ended: false,
        ownMessageSeen: false,
        unverifiedInput: false,
        foreign: [],
        assistants: [],
      };
      this.turns.set(turn, state);
    }
    return state;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener failures must not break the event fold.
      }
    }
  }

  /** Fold one observed durable session event (frames of `observeEvent`). */
  handleEvent(event: SessionEvent): void {
    if (!event || typeof event.type !== 'string') return;
    const eventSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined;
    if (eventSeq !== undefined) {
      // Baseline history replay and the live stream may deliver the same seq.
      if (this.seenSeqs.has(eventSeq)) return;
      this.seenSeqs.add(eventSeq);
    }
    const data = asRecord(event.data);
    switch (event.type) {
      case 'turn/start': {
        const turn = numberOf(data.turn);
        if (turn === undefined) break;
        const state = this.ensure(turn);
        state.started = true;
        if (!this.openTurns.includes(turn)) this.openTurns.push(turn);
        break;
      }
      case 'turn/end': {
        const turn = numberOf(data.turn);
        if (turn === undefined) break;
        const state = this.ensure(turn);
        state.ended = true;
        state.end = parseTurnEnd(data.reason);
        const idx = this.openTurns.indexOf(turn);
        if (idx >= 0) this.openTurns.splice(idx, 1);
        break;
      }
      case 'step/start': {
        // DSH always emits turn/start before step/start; tolerate a missed
        // turn/start by treating an unknown open turn from step/start.
        const turn = numberOf(data.turn);
        if (turn === undefined) break;
        const state = this.ensure(turn);
        if (!state.ended && !this.openTurns.includes(turn)) this.openTurns.push(turn);
        break;
      }
      case 'user/message': {
        const source = asRecord(data.source);
        const isOwn = isOwnUserSource(source, this.requestId);
        let turn = this.openTurns.length > 0 ? this.openTurns[this.openTurns.length - 1] : undefined;
        if (turn === undefined && this.claimedTurn !== undefined && !this.ensure(this.claimedTurn).ended) {
          turn = this.claimedTurn;
        }
        if (turn === undefined) {
          if (isOwn) this.orphanOwnMessages += 1;
          break;
        }
        const state = this.ensure(turn);
        if (isOwn) {
          // The turn's turn/start was not observed: it was already open when the
          // subscription became ready and no baseline history was folded. We
          // cannot prove our prompt was this turn's first input -> fail closed.
          if (!state.started) state.unverifiedInput = true;
          state.ownMessageSeen = true;
          if (!this.ownMessageTurns.includes(turn)) this.ownMessageTurns.push(turn);
        } else if (isForeignUserSource(source, this.requestId)) {
          state.foreign.push(describeForeignSource(source));
        }
        break;
      }
      case 'assistant/message': {
        const turn = numberOf(data.turn);
        if (turn === undefined) break;
        const surfaceOp = (event as { surfaceOp?: unknown }).surfaceOp;
        // Only append-surface assistant messages are final visible replies.
        if (surfaceOp !== undefined && surfaceOp !== 'append') break;
        const state = this.ensure(turn);
        const seq = typeof event.seq === 'number' ? event.seq : Number.MAX_SAFE_INTEGER;
        const extracted = extractAssistantContent(data);
        state.assistants.push({
          seq,
          text: extracted.text,
          interrupted: data.interrupted === true,
          toolCall: extracted.toolCall,
        });
        break;
      }
      default:
        break;
    }
    if (eventSeq !== undefined && eventSeq > this.lastSeq) this.lastSeq = eventSeq;
    this.dispatchEvent(event);
    this.notify();
  }

  /**
   * Fold one `agent/inbox/claimed` Cordis payload. Returns matched:true only
   * when the claimed message is this task's requestId.
   */
  recordClaim(payload: TurnClaimRecord): ClaimRecordResult {
    const message = payload?.message;
    const source = message && typeof message === 'object' ? message.source : undefined;
    // Own claim only for a user-kind source carrying exactly our requestId.
    if (!isOwnUserSource(source, this.requestId)) return { matched: false };
    const turn = numberOf(payload.turn);
    if (turn === undefined) return { matched: false };
    if (this.claimedTurn === undefined) this.claimedTurn = turn;
    else if (this.claimedTurn !== turn) this.claimConflict = true;
    if (this.claimAgent === undefined) this.claimAgent = payload.agent;
    this.ensure(turn).claimed = true;
    this.notify();
    return { matched: true, turn };
  }

  /** Turn T attributed to this task, or undefined when it has not been located yet. */
  targetTurn(): number | undefined {
    if (this.claimedTurn !== undefined) return this.claimedTurn;
    return this.ownMessageTurns.length > 0 ? this.ownMessageTurns[0] : undefined;
  }

  isEnded(turn: number): boolean {
    return this.turns.get(turn)?.ended === true;
  }

  isConflicted(): boolean {
    if (this.claimConflict) return true;
    if (this.ownMessageTurns.length > 1) return true;
    if (this.claimedTurn !== undefined && this.ownMessageTurns.length > 0 && !this.ownMessageTurns.includes(this.claimedTurn)) {
      return true;
    }
    return false;
  }

  facts(turn: number): AttributionFacts {
    const state = this.turns.get(turn);
    const locatedByClaim = this.claimedTurn === turn;
    const locatedByUserMessage = this.ownMessageTurns.includes(turn);
    if (!state) {
      return {
        turn,
        locatedByClaim,
        locatedByUserMessage,
        conflict: this.isConflicted(),
        ended: false,
        foreignSources: [],
        ownMessageSeen: false,
        hasAssistant: false,
        lastAssistantInterrupted: false,
      };
    }
    const last = state.assistants.length > 0 ? state.assistants[state.assistants.length - 1] : undefined;
    // A tool-call assistant message is an intermediate model step (DSH appends
    // one every step). Only messages after the last tool-call message are
    // eligible as partial candidates, and only the last raw message — when it
    // is tool-call-free, complete and non-empty — can be the final result.
    let tailStart = 0;
    for (let index = state.assistants.length - 1; index >= 0; index--) {
      if (state.assistants[index]!.toolCall) {
        tailStart = index + 1;
        break;
      }
    }
    const candidates = state.assistants.slice(tailStart);
    let lastCompleteText: string | undefined;
    let partialText: string | undefined;
    for (const entry of candidates) {
      if (!entry.interrupted && entry.text.length > 0) lastCompleteText = entry.text;
      if (entry.text.length > 0) partialText = entry.text;
    }
    const lastAssistantInterrupted = last !== undefined && !last.toolCall && last.interrupted === true;
    const finalText = last !== undefined && !last.toolCall && !last.interrupted && last.text.length > 0 ? last.text : undefined;
    const facts: {
      turn: number;
      locatedByClaim: boolean;
      locatedByUserMessage: boolean;
      conflict: boolean;
      ended: boolean;
      endKind?: string;
      endCauseKind?: string;
      endDetail?: string;
      foreignSources: readonly string[];
      ownMessageSeen: boolean;
      inputUnverified?: boolean;
      hasAssistant: boolean;
      lastAssistantInterrupted: boolean;
      finalText?: string;
      lastCompleteText?: string;
      partialText?: string;
    } = {
      turn,
      locatedByClaim,
      locatedByUserMessage,
      conflict: this.isConflicted(),
      ended: state.ended,
      foreignSources: [...state.foreign],
      ownMessageSeen: state.ownMessageSeen,
      hasAssistant: state.assistants.length > 0,
      lastAssistantInterrupted,
    };
    if (state.unverifiedInput) facts.inputUnverified = true;
    if (state.end?.kind !== undefined) facts.endKind = state.end.kind;
    if (state.end?.causeKind !== undefined) facts.endCauseKind = state.end.causeKind;
    if (state.end?.detail !== undefined) facts.endDetail = state.end.detail;
    if (finalText !== undefined) facts.finalText = finalText;
    if (lastCompleteText !== undefined) facts.lastCompleteText = lastCompleteText;
    if (partialText !== undefined) facts.partialText = partialText;
    return facts;
  }

  /**
   * Resolve true when predicate holds, false on timeout or abort. Never
   * rejects; callers check `signal.aborted` and `pumpError` on false.
   */
  waitFor(predicate: () => boolean, options: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    if (options.signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        off();
        options.signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const check = (): void => {
        if (predicate()) finish(true);
      };
      const onAbort = (): void => finish(false);
      const off = this.onChange(check);
      timer = setTimeout(() => finish(false), Math.max(0, options.timeoutMs));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (predicate()) finish(true);
    });
  }

  /** Wait until a newly observed event matches predicate (used for wait re-arm signals). */
  waitForEvent(predicate: (event: SessionEvent) => boolean, options: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean> {
    if (options.signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        off();
        this.eventWaiters.delete(waiter);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const waiter = (event: SessionEvent): void => {
        let matched = false;
        try {
          matched = predicate(event);
        } catch {
          matched = false;
        }
        if (matched) finish(true);
      };
      const onAbort = (): void => finish(false);
      const off = (): void => {
        // nothing beyond eventWaiters deletion
      };
      this.eventWaiters.add(waiter);
      timer = setTimeout(() => finish(false), Math.max(0, options.timeoutMs));
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Called by handleEvent so waitForEvent listeners see every event. */
  dispatchEvent(event: SessionEvent): void {
    for (const waiter of [...this.eventWaiters]) {
      try {
        waiter(event);
      } catch {
        // ignore waiter errors
      }
    }
  }
}

export interface ClassifyOptions {
  readonly cancelRequested?: boolean;
}

/**
 * Turn facts → final executor outcome. Returns undefined while T is still
 * open. Ownership conflicts and unverified input always make the outcome
 * ambiguous; foreign input is only downgraded to a soft attribution warning
 * when no cancellation was requested and the turn normally completed with a
 * non-blank final text (see classifyTurnCore).
 */
export function classifyTurn(facts: AttributionFacts, options: ClassifyOptions = {}): ExecutorResult | undefined {
  const outcome = classifyTurnCore(facts, options);
  // M17e: every executor result/uncertainty leaving the tracker is bounded in
  // Unicode code points (never splits surrogate pairs).
  return outcome === undefined ? undefined : boundOutcome(outcome);
}

function classifyTurnCore(facts: AttributionFacts, options: ClassifyOptions = {}): ExecutorResult | undefined {
  if (!facts.ended) return undefined;
  const cancelRequested = options.cancelRequested === true;
  const partial = facts.partialText;
  // Only a non-blank complete final text can ever be a result. The real
  // TurnTracker already trims and rejects empty text; guard direct callers too.
  const finalText = typeof facts.finalText === 'string' && facts.finalText.trim().length > 0 ? facts.finalText : undefined;
  if (facts.conflict) {
    return {
      status: 'ambiguous',
      uncertainty: `无法确认任务 turn 的归属（claim 与 user/message 指向不一致或出现多个 turn），未采用任何文本作为结果。`,
    };
  }
  if (facts.foreignSources.length > 0) {
    // Downgrade only: a normally completed turn with a complete final text and
    // verified own input still delivers its result, with a soft warning. The
    // foreign sources stay available as diagnostics (labels only, never text).
    // Everything else — a cancellation in progress (cancelRequested), unverified
    // input, interrupted/aborted/error/blocked/unknown end, or no final text —
    // keeps the original hard ambiguous outcome. Cancellation never softens:
    // the cancellation path must not deliver a result or a warning.
    if (
      cancelRequested !== true &&
      facts.inputUnverified !== true &&
      facts.lastAssistantInterrupted !== true &&
      (facts.endKind ?? 'unknown') === 'completed' &&
      finalText !== undefined
    ) {
      return {
        status: 'completed',
        result: finalText,
        attributionWarning: RESULT_ATTRIBUTION_WARNING,
        attributionSources: [...facts.foreignSources],
      };
    }
    return {
      status: 'ambiguous',
      uncertainty: `turn ${facts.turn} 含非本任务的输入（${facts.foreignSources.join('、')}），无法确认结果归属，未采用该 turn 的文本。`,
    };
  }
  if (facts.inputUnverified === true) {
    return {
      status: 'ambiguous',
      uncertainty: `turn ${facts.turn} 在本插件订阅前已开始，且未能补读其基线历史，无法确认本任务的输入是该 turn 的首个输入，未采用该 turn 的文本。`,
    };
  }
  const endKind = facts.endKind ?? 'unknown';
  switch (endKind) {
    case 'completed': {
      if (!facts.lastAssistantInterrupted && finalText !== undefined) {
        return { status: 'completed', result: finalText };
      }
      if (facts.lastAssistantInterrupted) {
        if (cancelRequested) {
          return partial === undefined
            ? { status: 'cancelled', uncertainty: '任务已取消；回复被中断，没有可保留的内容。' }
            : { status: 'cancelled', result: partial, uncertainty: '任务已取消；回复被中断，仅保留已输出的部分内容。' };
        }
        return partial === undefined
          ? { status: 'ambiguous', uncertainty: '回复被中断，未取得任何内容。' }
          : { status: 'ambiguous', result: partial, uncertainty: '回复被中断，仅取得部分内容，结果可能不完整。' };
      }
      return {
        status: 'ambiguous',
        uncertainty: `会话 turn ${facts.turn} 已结束（completed），但没有可归属的完整文本回复。`,
      };
    }
    case 'aborted': {
      const cause = facts.endCauseKind ?? 'unknown';
      if (cancelRequested || cause === 'user') {
        const prefix = cancelRequested ? '任务已取消' : '会话 turn 被用户中止';
        if (partial !== undefined) {
          return { status: 'cancelled', result: partial, uncertainty: `${prefix}；仅保留已输出的部分内容，结果不完整。` };
        }
        return { status: 'cancelled', uncertainty: cancelRequested ? '任务已取消。' : '会话 turn 被用户中止。' };
      }
      return partial === undefined
        ? { status: 'ambiguous', uncertainty: `会话 turn ${facts.turn} 被中止（原因：${cause}），未取得完整结果。` }
        : { status: 'ambiguous', result: partial, uncertainty: `会话 turn ${facts.turn} 被中止（原因：${cause}），仅取得部分内容，结果可能不完整。` };
    }
    case 'interrupted': {
      if (cancelRequested) {
        return partial === undefined
          ? { status: 'cancelled', uncertainty: '任务已取消；回复被中断，没有可保留的内容。' }
          : { status: 'cancelled', result: partial, uncertainty: '任务已取消；回复被中断，仅保留已输出的部分内容。' };
      }
      return partial === undefined
        ? { status: 'ambiguous', uncertainty: '回复被中断，未取得任何内容。' }
        : { status: 'ambiguous', result: partial, uncertainty: '回复被中断，仅取得部分内容，结果可能不完整。' };
    }
    case 'max-tokens': {
      return partial === undefined
        ? { status: 'ambiguous', uncertainty: '输出达到长度上限，未取得完整结果。' }
        : { status: 'ambiguous', result: partial, uncertainty: '输出达到长度上限，仅取得部分内容，结果可能不完整。' };
    }
    case 'blocked': {
      return { status: 'failed', uncertainty: `会话 turn ${facts.turn} 被阻塞（blocked），任务未执行完成。` };
    }
    case 'error': {
      return { status: 'failed', uncertainty: `会话 turn ${facts.turn} 执行失败：${facts.endDetail ?? '未知错误'}` };
    }
    case 'forked': {
      return { status: 'ambiguous', uncertainty: '会话 turn 以 fork 边界结束，无法取得本任务结果。' };
    }
    default: {
      return { status: 'ambiguous', uncertainty: `会话 turn ${facts.turn} 以未知原因结束（${endKind}），结果不确定。` };
    }
  }
}
