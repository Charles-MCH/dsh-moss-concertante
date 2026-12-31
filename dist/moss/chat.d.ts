/**
 * Minimal MOSS text-model client (OpenAI-compatible `/v1` endpoints).
 *
 * Independent of the live-call connection: no SDK, no `.env` read, no disk
 * writes, no logging. Every public function resolves to a plain result object
 * and NEVER throws. Failures carry a stable machine code (never an upstream
 * body, a prompt or the API key):
 *
 *   http-<status> | timeout | network | bad-json | empty-content | missing-key |
 *   bad-config
 *
 * `bad-config` means the configured base URL is not acceptable: it must be
 * `https:`, or plain `http:` only on a loopback test host
 * (127.0.0.1 / localhost / ::1), and it must NEVER carry userinfo
 * (`user:pass@host`). This check runs before any network request.
 *
 * The API key travels ONLY in the `Authorization: Bearer` header (never in the
 * URL, the body, a result field or an error string). Responses are read with a
 * hard 1 MiB byte cap; oversize bodies are treated as `bad-json`.
 *
 * The text model shares the MOSS open platform with the realtime voice/TTS
 * endpoints (`https://api.moss.cn/v1`, model `nex-n2.6`). `thinking.type` only
 * accepts `enabled`; `reasoning_effort` is `low | high | max`.
 */
/** Official MOSS text-model API base (new domain; override via `baseUrl` for tests). */
export declare const MOSS_LLM_BASE_URL = "https://api.moss.cn/v1";
/** Default MOSS text model. */
export declare const MOSS_LLM_MODEL = "nex-n2.6";
/** Hard cap for one text-model response body (bytes). */
export declare const MOSS_LLM_MAX_RESPONSE_BYTES: number;
/** Default deadline for GET /models. */
export declare const MOSS_LLM_DEFAULT_LIST_TIMEOUT_MS = 10000;
/** Default deadline for POST /chat/completions (reasoning models can be slow). */
export declare const MOSS_LLM_DEFAULT_COMPLETE_TIMEOUT_MS = 30000;
/** Default `max_tokens` (shared with reasoning budget; too small may yield empty content). */
export declare const MOSS_LLM_DEFAULT_MAX_TOKENS = 1024;
/** Default `reasoning_effort`. */
export declare const MOSS_LLM_DEFAULT_REASONING_EFFORT = "low";
/** Default `temperature`. */
export declare const MOSS_LLM_DEFAULT_TEMPERATURE = 0;
/** Stable failure codes returned by the text-model client. */
export type MossLlmErrorCode = 'missing-key' | 'bad-config' | 'timeout' | 'network' | 'bad-json' | 'empty-content' | `http-${number}`;
export type MossReasoningEffort = 'low' | 'high' | 'max';
export interface MossChatMessage {
    role: string;
    content: string;
}
export interface MossUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
}
export interface MossListModelsOptions {
    apiKey: string;
    baseUrl?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}
export interface MossListModelsResult {
    ok: boolean;
    modelIds: string[];
    latencyMs: number;
    errorCode?: MossLlmErrorCode;
}
export interface MossCompleteOptions {
    apiKey: string;
    baseUrl?: string;
    model?: string;
    messages: MossChatMessage[];
    maxTokens?: number;
    reasoningEffort?: MossReasoningEffort;
    json?: boolean;
    temperature?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}
export interface MossCompleteResult {
    ok: boolean;
    content: string;
    finishReason: string | null;
    usage: MossUsage | null;
    latencyMs: number;
    model: string;
    errorCode?: MossLlmErrorCode;
}
/** True when `baseUrl` passes the text-model base-URL policy above. */
export declare function isValidMossLlmBaseUrl(baseUrl: unknown): boolean;
/**
 * Display / log / RPC-safe form of a configured base URL: canonicalized,
 * trailing slashes removed and userinfo stripped. Never echoes credentials or
 * an unparseable raw value.
 */
export declare function safeMossLlmBaseUrl(baseUrl: unknown): string;
/**
 * GET `${baseUrl}/models` -> model IDs. Never throws.
 */
export declare function listModels(options: MossListModelsOptions): Promise<MossListModelsResult>;
/**
 * POST `${baseUrl}/chat/completions` -> one non-streaming completion.
 *
 * Fixed request fields: `stream:false` and `thinking:{type:'enabled'}`.
 * `json:true` adds `response_format:{type:'json_object'}`. Never throws.
 * Returned `content` is the model output the caller asked for; failure
 * results always have empty `content` and never contain the API key or an
 * upstream error body.
 */
export declare function complete(options: MossCompleteOptions): Promise<MossCompleteResult>;
