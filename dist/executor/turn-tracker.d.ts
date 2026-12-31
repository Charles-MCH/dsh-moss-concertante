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
    readonly message: {
        readonly source?: {
            readonly rpcId?: string;
        } & Record<string, unknown>;
    } | undefined;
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
/** Hard code-point bound for any result text returned by the executor. */
export declare const MAX_RESULT_CHARS = 20000;
/** Hard code-point bound for any uncertainty/explanation returned by the executor. */
export declare const MAX_UNCERTAINTY_CHARS = 4000;
/**
 * Soft warning attached to a completed result when the task's turn also saw
 * foreign input. The result is still delivered (downgrade, not block); the
 * warning must precede the result in the final commentary text.
 */
export declare const RESULT_ATTRIBUTION_WARNING = "\u6CE8\u610F\uFF1A\u4EFB\u52A1\u8FD0\u884C\u671F\u95F4\u68C0\u6D4B\u5230\u672C\u4EFB\u52A1\u4E4B\u5916\u7684\u8F93\u5165\uFF0C\u4EE5\u4E0B\u7ED3\u679C\u53EF\u80FD\u5305\u542B\u5F52\u5C5E\u4E0D\u786E\u5B9A\u7684\u6587\u672C\u3002";
/** Clamp text to at most `max` Unicode code points (never splits a surrogate pair). */
export declare function clampCodePoints(text: string, max: number): string;
/** Bound a complete/partial result text. */
export declare function clampResultText(text: string): string;
/** Bound any executor outcome (result, uncertainty, warning and sources) to fixed code-point limits. */
export declare function boundOutcome<T extends ExecutorResult>(outcome: T): T;
/** True when any content block of an assistant message is a `tool-call`. */
export declare function contentHasToolCall(content: unknown): boolean;
/** Extract only model-facing text blocks from a message's content. */
export declare function extractTextFromContent(content: unknown): string;
/** Text + tool-call flag of one `assistant/message` event's `data.message.content`. */
export declare function extractAssistantContent(eventData: unknown): {
    readonly text: string;
    readonly toolCall: boolean;
};
/** Text of one `assistant/message` event's `data.message.content`. */
export declare function extractAssistantTextData(eventData: unknown): string;
/**
 * Dedicated source kind for a mid-turn user supplement delivered by the
 * foreground `dsh_task_update` tool. A `user/message` carrying this kind
 * belongs to the task whose turn is already open, so it is neither foreign
 * input nor a second claim. It is also declared in the DSH `MessageSourceMap`
 * extension vocabulary at runtime (unknown kinds simply fall through).
 */
export declare const VOICE_UPDATE_SOURCE_KIND = "concertante-voice-update";
/**
 * Allowlist of harness-injected context sources (DSH `MessageSourceMap`
 * producers declared by the rc.4 plugins). These are not human/agent input
 * and therefore do not contaminate turn ownership.
 *
 * This is deliberately an ALLOWLIST: `MessageSourceMap` is merge-extensible,
 * so an unknown `source.kind` must be treated as foreign input (fail closed)
 * rather than silently trusted as harness context.
 */
export declare const INTERNAL_CONTEXT_SOURCE_KINDS: ReadonlySet<string>;
/**
 * True only for this task's own admitted prompt: a `user`-kind source that
 * carries exactly our requestId and is not a relay. Harness-injected context
 * or another producer that happens to carry an rpcId are NOT own input.
 */
export declare function isOwnUserSource(source: unknown, requestId: string): boolean;
/**
 * True when a `user/message` source inside turn T is input not belonging to
 * this task: a different rpcId (human prompt/steer), a human-authored message
 * without rpcId, another agent's relay/team message, any unknown producer
 * kind (allowlist), or a relay form. Known harness-injected context kinds are
 * not foreign input.
 */
export declare function isForeignUserSource(source: unknown, requestId: string): boolean;
export interface ClaimRecordResult {
    readonly matched: boolean;
    readonly turn?: number;
}
/** Per-task fold of observed session events plus the claim signal. */
export declare class TurnTracker {
    readonly turns: Map<number, TurnState>;
    readonly openTurns: number[];
    /** Turns whose `user/message.source.rpcId === requestId` was observed. */
    readonly ownMessageTurns: number[];
    claimedTurn?: number;
    claimAgent?: object;
    claimConflict: boolean;
    orphanOwnMessages: number;
    /** Highest processed event seq; -1 matches DSH's empty-session cursor. */
    lastSeq: number;
    private readonly listeners;
    private readonly eventWaiters;
    /** Durable seq already folded (live frames and baseline history overlap idempotently). */
    private readonly seenSeqs;
    readonly requestId: string;
    constructor(requestId: string);
    private ensure;
    onChange(listener: () => void): () => void;
    notify(): void;
    /** Fold one observed durable session event (frames of `observeEvent`). */
    handleEvent(event: SessionEvent): void;
    /**
     * Fold one `agent/inbox/claimed` Cordis payload. Returns matched:true only
     * when the claimed message is this task's requestId.
     */
    recordClaim(payload: TurnClaimRecord): ClaimRecordResult;
    /** Turn T attributed to this task, or undefined when it has not been located yet. */
    targetTurn(): number | undefined;
    isEnded(turn: number): boolean;
    isConflicted(): boolean;
    facts(turn: number): AttributionFacts;
    /**
     * Resolve true when predicate holds, false on timeout or abort. Never
     * rejects; callers check `signal.aborted` and `pumpError` on false.
     */
    waitFor(predicate: () => boolean, options: {
        timeoutMs: number;
        signal?: AbortSignal;
    }): Promise<boolean>;
    /** Wait until a newly observed event matches predicate (used for wait re-arm signals). */
    waitForEvent(predicate: (event: SessionEvent) => boolean, options: {
        timeoutMs: number;
        signal?: AbortSignal;
    }): Promise<boolean>;
    /** Called by handleEvent so waitForEvent listeners see every event. */
    dispatchEvent(event: SessionEvent): void;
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
export declare function classifyTurn(facts: AttributionFacts, options?: ClassifyOptions): ExecutorResult | undefined;
