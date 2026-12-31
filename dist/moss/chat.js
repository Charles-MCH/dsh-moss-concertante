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
export const MOSS_LLM_BASE_URL = 'https://api.moss.cn/v1';
/** Default MOSS text model. */
export const MOSS_LLM_MODEL = 'nex-n2.6';
/** Hard cap for one text-model response body (bytes). */
export const MOSS_LLM_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Default deadline for GET /models. */
export const MOSS_LLM_DEFAULT_LIST_TIMEOUT_MS = 10_000;
/** Default deadline for POST /chat/completions (reasoning models can be slow). */
export const MOSS_LLM_DEFAULT_COMPLETE_TIMEOUT_MS = 30_000;
/** Default `max_tokens` (shared with reasoning budget; too small may yield empty content). */
export const MOSS_LLM_DEFAULT_MAX_TOKENS = 1024;
/** Default `reasoning_effort`. */
export const MOSS_LLM_DEFAULT_REASONING_EFFORT = 'low';
/** Default `temperature`. */
export const MOSS_LLM_DEFAULT_TEMPERATURE = 0;
/** Internal tagged failure; never escapes the public API. */
class ClientFailure extends Error {
    errorCode;
    constructor(errorCode) {
        // The message is only the machine code: no upstream body or key can leak.
        super(errorCode);
        this.name = 'MossLlmClientFailure';
        this.errorCode = errorCode;
    }
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nowMs() {
    return Date.now();
}
function elapsedSince(started) {
    return Math.max(0, Math.round(nowMs() - started));
}
/**
 * Validate and canonicalize a configured base URL.
 * Allowed: `https:` anywhere, or plain `http:` only on a loopback test host
 * (127.0.0.1 / localhost / ::1). Any URL carrying userinfo (user:pass@host)
 * is rejected. Returns null when the URL is not acceptable.
 */
function normalizeBaseUrl(baseUrl) {
    const raw = typeof baseUrl === 'string' && baseUrl.trim().length > 0 ? baseUrl.trim() : MOSS_LLM_BASE_URL;
    let parsed;
    try {
        parsed = new URL(raw);
    }
    catch {
        return null;
    }
    // Credentials never belong in the URL: the API key travels only in the
    // Authorization header, and userinfo would leak into logs and RPC results.
    if (parsed.username.length > 0 || parsed.password.length > 0)
        return null;
    if (parsed.protocol !== 'https:') {
        if (parsed.protocol !== 'http:')
            return null;
        const host = parsed.hostname.toLowerCase();
        const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
        if (!loopback)
            return null;
    }
    return parsed.toString().replace(/\/+$/u, '');
}
/** True when `baseUrl` passes the text-model base-URL policy above. */
export function isValidMossLlmBaseUrl(baseUrl) {
    return normalizeBaseUrl(baseUrl) !== null;
}
/**
 * Display / log / RPC-safe form of a configured base URL: canonicalized,
 * trailing slashes removed and userinfo stripped. Never echoes credentials or
 * an unparseable raw value.
 */
export function safeMossLlmBaseUrl(baseUrl) {
    const raw = typeof baseUrl === 'string' && baseUrl.trim().length > 0 ? baseUrl.trim() : MOSS_LLM_BASE_URL;
    try {
        const parsed = new URL(raw);
        parsed.username = '';
        parsed.password = '';
        return parsed.toString().replace(/\/+$/u, '');
    }
    catch {
        return MOSS_LLM_BASE_URL;
    }
}
function normalizeTimeout(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
function normalizeMaxTokens(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        return fallback;
    return Math.max(1, Math.floor(value));
}
function normalizeTemperature(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    if (value < 0)
        return 0;
    if (value > 2)
        return 2;
    return value;
}
function normalizeReasoningEffort(value) {
    return value === 'low' || value === 'high' || value === 'max' ? value : MOSS_LLM_DEFAULT_REASONING_EFFORT;
}
function abortError() {
    const error = new Error('aborted');
    error.name = 'AbortError';
    return error;
}
/** Reject as soon as `signal` aborts, even if the wrapped promise never settles. */
function raceAbort(promise, signal) {
    if (signal.aborted)
        return Promise.reject(signal.reason instanceof Error ? signal.reason : abortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : abortError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
function cancelResponseBody(response) {
    try {
        const stream = response.body;
        if (stream !== undefined && stream !== null && typeof stream.cancel === 'function') {
            const cancelled = stream.cancel();
            if (cancelled !== undefined && typeof cancelled.catch === 'function')
                cancelled.catch(() => undefined);
        }
    }
    catch {
        /* cancel is best effort only */
    }
}
/**
 * Read a response body as UTF-8 text with a hard byte cap. Streams when a
 * reader is available, otherwise falls back to `response.text()` and still
 * enforces the cap afterwards. Oversize bodies become `bad-json`.
 */
async function readResponseTextBounded(response, maxBytes) {
    const body = response.body;
    if (body !== undefined && body !== null && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let total = 0;
        try {
            for (;;) {
                const step = await reader.read();
                if (step.done)
                    break;
                const value = step.value;
                if (value === undefined)
                    continue;
                total += value.byteLength;
                if (total > maxBytes) {
                    try {
                        await reader.cancel?.();
                    }
                    catch {
                        /* ignore */
                    }
                    throw new ClientFailure('bad-json');
                }
                chunks.push(value);
            }
        }
        finally {
            try {
                reader.releaseLock?.();
            }
            catch {
                /* ignore */
            }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder().decode(merged);
    }
    if (typeof response.text !== 'function')
        throw new ClientFailure('bad-json');
    const text = await response.text();
    if (typeof text !== 'string')
        throw new ClientFailure('bad-json');
    if (new TextEncoder().encode(text).byteLength > maxBytes)
        throw new ClientFailure('bad-json');
    return text;
}
/**
 * One JSON request under a deadline. Never throws: returns `http-<status>`,
 * `timeout`, `network` or `bad-json`. The API key only goes in the header.
 */
async function requestJson(params) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, params.timeoutMs);
    timer.unref?.();
    const headers = {
        Authorization: `Bearer ${params.apiKey}`,
        Accept: 'application/json',
    };
    if (params.method === 'POST')
        headers['Content-Type'] = 'application/json';
    const init = {
        method: params.method,
        headers,
        signal: controller.signal,
    };
    let serialized;
    if (params.body !== undefined) {
        try {
            serialized = JSON.stringify(params.body);
        }
        catch {
            clearTimeout(timer);
            return { ok: false, errorCode: 'network' };
        }
        init.body = serialized;
    }
    const work = (async () => {
        const response = await params.fetchFn(params.url, init);
        if (!response.ok) {
            cancelResponseBody(response);
            throw new ClientFailure(`http-${response.status}`);
        }
        const text = await readResponseTextBounded(response, MOSS_LLM_MAX_RESPONSE_BYTES);
        try {
            return JSON.parse(text);
        }
        catch {
            throw new ClientFailure('bad-json');
        }
    })();
    // If the abort race wins, the abandoned request must not surface as an
    // unhandled rejection.
    work.catch(() => undefined);
    try {
        const json = await raceAbort(work, controller.signal);
        return { ok: true, json };
    }
    catch (error) {
        if (timedOut)
            return { ok: false, errorCode: 'timeout' };
        if (error instanceof ClientFailure)
            return { ok: false, errorCode: error.errorCode };
        return { ok: false, errorCode: 'network' };
    }
    finally {
        clearTimeout(timer);
    }
}
function resolveFetch(fetchImpl) {
    if (typeof fetchImpl === 'function')
        return fetchImpl;
    return typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
}
function apiKeyOf(options) {
    if (options === null || options === undefined || typeof options !== 'object')
        return null;
    const key = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    return key.length > 0 ? key : null;
}
function extractModelIds(body) {
    let list;
    if (Array.isArray(body))
        list = body;
    else if (isRecord(body)) {
        if (Array.isArray(body.data))
            list = body.data;
        else if (Array.isArray(body.models))
            list = body.models;
        else if (Array.isArray(body.items))
            list = body.items;
        else
            return null;
    }
    else
        return null;
    if (!Array.isArray(list))
        return null;
    const ids = [];
    for (const entry of list) {
        if (typeof entry === 'string' && entry.length > 0) {
            ids.push(entry);
            continue;
        }
        if (!isRecord(entry))
            continue;
        const id = entry.id ?? entry.model ?? entry.name;
        if (typeof id === 'string' && id.length > 0)
            ids.push(id);
    }
    return ids;
}
function extractUsage(raw) {
    if (!isRecord(raw))
        return null;
    const pick = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
    const promptTokens = pick(raw.prompt_tokens);
    const completionTokens = pick(raw.completion_tokens);
    const totalTokens = pick(raw.total_tokens);
    if (promptTokens === null && completionTokens === null && totalTokens === null)
        return null;
    return {
        promptTokens: promptTokens ?? 0,
        completionTokens: completionTokens ?? 0,
        totalTokens: totalTokens ?? 0,
    };
}
/**
 * GET `${baseUrl}/models` -> model IDs. Never throws.
 */
export async function listModels(options) {
    const started = nowMs();
    const finish = (modelIds, errorCode) => ({
        ok: errorCode === undefined,
        modelIds,
        latencyMs: elapsedSince(started),
        ...(errorCode === undefined ? {} : { errorCode }),
    });
    try {
        const apiKey = apiKeyOf(options);
        if (apiKey === null)
            return finish([], 'missing-key');
        const baseUrl = normalizeBaseUrl(options.baseUrl);
        if (baseUrl === null)
            return finish([], 'bad-config');
        const fetchFn = resolveFetch(options.fetchImpl);
        if (fetchFn === null)
            return finish([], 'network');
        const timeoutMs = normalizeTimeout(options.timeoutMs, MOSS_LLM_DEFAULT_LIST_TIMEOUT_MS);
        const outcome = await requestJson({
            fetchFn,
            url: `${baseUrl}/models`,
            method: 'GET',
            apiKey,
            timeoutMs,
        });
        if (!outcome.ok)
            return finish([], outcome.errorCode);
        const modelIds = extractModelIds(outcome.json);
        if (modelIds === null)
            return finish([], 'bad-json');
        return finish(modelIds);
    }
    catch {
        return finish([], 'network');
    }
}
/**
 * POST `${baseUrl}/chat/completions` -> one non-streaming completion.
 *
 * Fixed request fields: `stream:false` and `thinking:{type:'enabled'}`.
 * `json:true` adds `response_format:{type:'json_object'}`. Never throws.
 * Returned `content` is the model output the caller asked for; failure
 * results always have empty `content` and never contain the API key or an
 * upstream error body.
 */
export async function complete(options) {
    const started = nowMs();
    const requestedModel = typeof options?.model === 'string' && options.model.trim().length > 0
        ? options.model.trim()
        : MOSS_LLM_MODEL;
    const failure = (errorCode, extra) => ({
        ok: false,
        content: '',
        finishReason: extra?.finishReason ?? null,
        usage: extra?.usage ?? null,
        latencyMs: elapsedSince(started),
        model: extra?.model ?? requestedModel,
        errorCode,
    });
    try {
        const apiKey = apiKeyOf(options);
        if (apiKey === null)
            return failure('missing-key');
        const baseUrl = normalizeBaseUrl(options.baseUrl);
        if (baseUrl === null)
            return failure('bad-config');
        const fetchFn = resolveFetch(options.fetchImpl);
        if (fetchFn === null)
            return failure('network');
        const timeoutMs = normalizeTimeout(options.timeoutMs, MOSS_LLM_DEFAULT_COMPLETE_TIMEOUT_MS);
        const maxTokens = normalizeMaxTokens(options.maxTokens, MOSS_LLM_DEFAULT_MAX_TOKENS);
        const temperature = normalizeTemperature(options.temperature, MOSS_LLM_DEFAULT_TEMPERATURE);
        const reasoningEffort = normalizeReasoningEffort(options.reasoningEffort);
        const messages = Array.isArray(options.messages) ? options.messages : [];
        const requestBody = {
            model: requestedModel,
            messages,
            max_tokens: maxTokens,
            thinking: { type: 'enabled' },
            reasoning_effort: reasoningEffort,
            temperature,
            stream: false,
            ...(options.json === true ? { response_format: { type: 'json_object' } } : {}),
        };
        const outcome = await requestJson({
            fetchFn,
            url: `${baseUrl}/chat/completions`,
            method: 'POST',
            apiKey,
            body: requestBody,
            timeoutMs,
        });
        if (!outcome.ok)
            return failure(outcome.errorCode);
        const body = outcome.json;
        if (!isRecord(body))
            return failure('bad-json');
        const responseModel = typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : requestedModel;
        const choices = Array.isArray(body.choices) ? body.choices : null;
        if (choices === null || choices.length === 0)
            return failure('bad-json', { model: responseModel });
        const first = isRecord(choices[0]) ? choices[0] : null;
        if (first === null)
            return failure('bad-json', { model: responseModel });
        const message = isRecord(first.message) ? first.message : null;
        const content = message !== null ? message.content : undefined;
        const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null;
        const usage = extractUsage(body.usage);
        if (typeof content !== 'string' || content.trim().length === 0) {
            return failure('empty-content', { model: responseModel, finishReason, usage });
        }
        return {
            ok: true,
            content,
            finishReason,
            usage,
            latencyMs: elapsedSince(started),
            model: responseModel,
        };
    }
    catch {
        return failure('network');
    }
}
//# sourceMappingURL=chat.js.map