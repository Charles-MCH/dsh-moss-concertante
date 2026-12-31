/**
 * DSH auxiliary-model review client.
 *
 * `dsh-auxiliary` review calls go through the optional DSH
 * `@deepseek-ai/dsh-auxiliary-model` task slot and the streaming
 * `ctx.llm.prepareCall(...)` / `prepared.stream(...)` path. This module has
 * NO static import of any DSH package: its dependencies are structural so the
 * plugin still loads (and type-checks) when the auxiliary-model package is
 * absent; `src/index.ts` binds the slot lazily with a variable specifier.
 *
 * Guarantees:
 *   - `complete()` NEVER throws; every failure resolves to a
 *     `ReviewModelResult` with a stable machine code (see below).
 *   - A result never carries the system/user prompts, the model output on
 *     failure, `failure.message` or an upstream body. The adapter never logs.
 *   - A non-local provider is only called after `getConsent() === true`,
 *     checked BEFORE `prepareCall`/`stream` (fail closed on any throw).
 *   - Only `text-delta` chunks are accumulated; reasoning blocks are ignored.
 *     Success requires an explicit `finish` chunk with `reason.kind === 'stop'`.
 *   - JSON parsing is left to the caller (`parseReviewJson` + validation).
 */
import type { ReviewModelClient } from './review-model.js';
/** Structural surface of the DSH auxiliary slot handle (`AuxiliarySlot`). */
export interface DshAuxiliarySlotLike {
    resolve(primary?: unknown, signal?: AbortSignal): Promise<DshAuxiliarySelectionLike | undefined | null>;
}
export interface DshAuxiliarySelectionLike {
    route?: {
        provider?: unknown;
        model?: unknown;
    } | null;
    configure?: unknown;
}
export interface DshPreparedCallLike {
    readonly config?: unknown;
    stream(options: unknown): AsyncIterable<unknown>;
}
/** Structural surface of `ctx.llm` used by the review call (streaming only). */
export interface DshLlmLike {
    prepareCall(config: unknown, signal?: AbortSignal, configure?: unknown): Promise<DshPreparedCallLike | undefined | null>;
}
export interface DshAuxiliaryReviewModelDeps {
    slot: DshAuxiliarySlotLike;
    llm: DshLlmLike;
    /** Cloud consent shared with the summarizer; only `true` allows non-local providers. */
    getConsent: () => boolean;
    /** Provider classification; unknown providers / throws are treated as non-local. */
    isLocalProvider: (providerId: string) => boolean;
    /** Current primary model, offered when the task follows the primary route. */
    getPrimary?: () => {
        provider: string;
        model: string;
    } | undefined;
}
export declare const DSH_REVIEW_DEFAULT_MAX_TOKENS = 1536;
export declare const DSH_REVIEW_DEFAULT_TIMEOUT_MS = 6000;
export declare const DSH_REVIEW_FALLBACK_MODEL = "dsh-auxiliary";
export declare function createDshAuxiliaryReviewModel(deps: DshAuxiliaryReviewModelDeps): ReviewModelClient;
