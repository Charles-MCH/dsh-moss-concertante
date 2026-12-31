import type { PreVoiceFilterPort, PreVoiceFrame } from '../delegation/ports.js';
import { type ReviewModelClient } from './review-model.js';
export type PreVoiceMode = 'off' | 'shadow' | 'on';
export interface PreVoiceLogger {
    debug?(...args: unknown[]): void;
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
}
export interface PreVoiceHistoryEntry {
    kind: PreVoiceFrame['kind'];
    status: string;
    text: string;
    at: number;
}
export interface PreVoiceRecentSpokenEntry {
    at: number;
    text: string;
}
export interface PreVoiceFilterDeps {
    getMode: () => PreVoiceMode;
    getReviewModel: () => ReviewModelClient | undefined;
    getRecentSpoken: () => readonly PreVoiceRecentSpokenEntry[];
    now?: () => number;
    logger?: PreVoiceLogger;
    /** Max output code points accepted for a summary. Default 1800. */
    budgetChars?: number;
    /** Only input longer than this (code points) is a summarize candidate. Default 2000. */
    summarizeThreshold?: number;
    /** Model call timeout (ms). Default 6000. */
    timeoutMs?: number;
    /** Max model calls per voice call. Default 12. */
    maxCallsPerCall?: number;
    /** Similarity function (0..1); defaults to character-bigram Jaccard. */
    similarity?: (a: string, b: string) => number;
    /**
     * Optional current voice-call identity. When provided, a change of the
     * returned id resets the per-call call budget, failure streak and decision
     * cache automatically. Without it the state lives as long as the filter
     * instance (use `resetCall()` at call boundaries).
     */
    getCallId?: () => string | number | null | undefined;
    /** Per-delegation history TTL (ms). Default 30 minutes; 0 disables pruning by age. */
    historyTtlMs?: number;
    /** Hard cap on the serialized model input (code points). Default 12000. */
    maxInputChars?: number;
    /** newText.text longer than this (code points) passes without calling the model. Default 8000. */
    maxNewTextChars?: number;
}
export declare const DEFAULT_PREVOICE_BUDGET_CHARS = 1800;
export declare const DEFAULT_PREVOICE_SUMMARIZE_THRESHOLD = 2000;
export declare const DEFAULT_PREVOICE_TIMEOUT_MS = 6000;
export declare const DEFAULT_PREVOICE_MAX_CALLS_PER_CALL = 12;
export declare const DEFAULT_PREVOICE_HISTORY_TTL_MS: number;
export declare const DEFAULT_PREVOICE_MAX_INPUT_CHARS = 12000;
export declare const DEFAULT_PREVOICE_MAX_NEW_TEXT_CHARS = 8000;
export declare const PREVOICE_MAX_HISTORY_PER_DELEGATION = 20;
export declare const PREVOICE_MAX_HISTORY_TEXT_CHARS = 2000;
export declare const PREVOICE_MAX_DELEGATIONS = 256;
export declare const PREVOICE_RECENT_SPOKEN_LIMIT = 6;
export declare const PREVOICE_CONSECUTIVE_FAILURE_LIMIT = 3;
export declare const PREVOICE_SIMILARITY_THRESHOLD = 0.8;
export declare const PREVOICE_MODEL_MAX_TOKENS = 1024;
/** Additional helpers exposed by the concrete filter (not part of the port). */
export interface PreVoiceFilter extends PreVoiceFilterPort {
    /** Drop all per-delegation history, caches and counters. */
    dispose(): void;
    /** Start a new voice call: reset call budget, failure streak and cache. */
    resetCall(): void;
    /** Read-only snapshot of one delegation's spoken history (metadata/debug/tests). */
    getHistory(delegationId: string): readonly PreVoiceHistoryEntry[];
    /** Last decision metadata recorded (never contains frame/summary text). */
    getLastDecisionMetadata(): Readonly<Record<string, unknown>> | undefined;
}
/** Collapse whitespace runs and trim (used for dedup / similarity only). */
export declare function normalizePreVoiceText(text: string): string;
export declare function stripPreVoiceSourcePrefix(text: string): string;
/** Default similarity: character-bigram Jaccard over code points (0..1). */
export declare function preVoiceSimilarity(a: string, b: string): number;
/** First 8 hex chars of the SHA-256 of the content (metadata-only logging). */
export declare function preVoiceContentHash(text: string): string;
export declare function createPreVoiceFilter(deps: PreVoiceFilterDeps): PreVoiceFilter;
