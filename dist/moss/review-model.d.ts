export interface ReviewModelResult {
    ok: boolean;
    content: string;
    latencyMs: number;
    model: string;
    errorCode: string | null;
}
export interface ReviewModelInput {
    system: string;
    user: string;
    maxTokens?: number;
    timeoutMs?: number;
}
export interface ReviewModelClient {
    readonly kind: 'moss' | 'dsh-auxiliary';
    complete(input: ReviewModelInput): Promise<ReviewModelResult>;
}
export interface MossReviewModelOptions {
    getApiKey: () => Promise<string | undefined> | string | undefined;
    baseUrl?: string;
    model?: string;
    fetchImpl?: unknown;
    timeoutMs?: number;
}
/**
 * MOSS-backed review client. Wraps `complete()` from `src/moss/chat.ts` with
 * `json: true`, `reasoningEffort: 'low'`, `temperature: 0` and a default
 * `maxTokens` of 1024. Never throws.
 */
export declare function createMossReviewModel(options: MossReviewModelOptions): ReviewModelClient;
/**
 * Tolerant parser for a review-model JSON reply:
 *   - strips a Markdown code fence (```json ... ``` or ``` ... ```),
 *   - tries each balanced `{ ... }` object in order, starting from every `{`
 *     candidate (so a malformed earlier brace does not hide a later valid
 *     object),
 *   - returns `undefined` when no balanced object parses.
 */
export declare function parseReviewJson(content: string): unknown | undefined;
/**
 * Build the review client for the configured model kind.
 * `'moss'` wraps the MOSS text model; `'dsh-auxiliary'` is delegated to
 * `deps.dshAuxiliary` (the DSH auxiliary-model adapter lives in
 * `src/moss/dsh-review-model.ts`, wired by `dshReviewModelClient()` in
 * `src/manager.ts`) and resolves to `undefined` when that provider is not
 * available.
 */
export declare function createReviewModel(kind: 'moss' | 'dsh-auxiliary', deps: {
    moss: MossReviewModelOptions;
    dshAuxiliary?: () => ReviewModelClient | undefined;
}): ReviewModelClient | undefined;
