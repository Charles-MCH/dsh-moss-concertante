import { notReadyDirectToolCatalog } from './direct-tools/catalog.js';
import { defaultAudioTicketStore } from './gateway/audio-tickets.js';
import { ensureActiveToken } from './gateway/auto-token.js';
import { getGatewayRuntime, peekPendingAutoToken, setPendingAutoToken, takePendingAutoToken } from './gateway/runtime.js';
import { detectTailscaleCandidates } from './gateway/tailscale.js';
import { PAIRING_LABEL_MAX_CHARS, PAIRING_MAX_PAYLOAD_BYTES, PAIRING_REDEEM_HINT, PAIRING_TOKEN_TTL_MAX_MS, PAIRING_TOKEN_TTL_MIN_MS, PAIRING_TOKEN_TTL_MS, PAIRING_VERSION, defaultPairingLabel, normalizePairingTokenTtlMs, pairingPayloadBytes, pairingPayloadText, qrVersionForByteLength, selectPairingHost, } from './gateway/pairing.js';
const CODE_PREFIX = 'moss-concertante/';
function success(value) {
    return { ok: true, value };
}
function failure(code, message, details = {}) {
    return {
        ok: false,
        error: { code: code.startsWith(CODE_PREFIX) ? code : `${CODE_PREFIX}${code}`, message, details },
    };
}
function badRequest(message) {
    const error = new Error(message);
    error.rpcCode = 'bad-request';
    throw error;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Payload as an object; null/undefined -> {}; anything else is a bad request. */
function record(payload) {
    if (payload === null || payload === undefined)
        return {};
    if (!isRecord(payload))
        badRequest('payload 必须是一个 JSON 对象。');
    return payload;
}
function errorMessage(error) {
    if (error instanceof Error)
        return error.message || error.name || '未知错误';
    if (typeof error === 'string')
        return error;
    try {
        const json = JSON.stringify(error);
        if (typeof json === 'string' && json.length > 0)
            return json;
    }
    catch {
        /* ignore */
    }
    return String(error);
}
function toFailure(error) {
    const recordError = isRecord(error) ? error : undefined;
    const rpcCode = typeof recordError?.rpcCode === 'string' ? recordError.rpcCode : undefined;
    if (rpcCode)
        return failure(rpcCode, errorMessage(error));
    const rawCode = typeof recordError?.code === 'string' ? recordError.code : '';
    if (rawCode.startsWith(CODE_PREFIX))
        return failure(rawCode, errorMessage(error));
    return failure('internal', errorMessage(error));
}
/** Hard cap for the MOSS voices response body (bytes) so a hostile/broken endpoint cannot exhaust memory (L5). */
export const MAX_VOICES_RESPONSE_BYTES = 2 * 1024 * 1024;
function voicesError(code, message) {
    const error = new Error(message);
    error.name = 'VoiceManagerError';
    error.code = `${CODE_PREFIX}${code}`;
    return error;
}
/**
 * Read a fetch Response body as UTF-8 text with a hard byte cap. Streams the
 * body when a reader is available; falls back to `response.text()` for simple
 * fetch fakes and still enforces the byte cap afterwards.
 */
async function readResponseTextBounded(response, maxBytes, onOversize = () => voicesError('voices-unavailable', `MOSS 音色列表响应超过 ${maxBytes} 字节上限。`)) {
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
                    throw onOversize();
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
    const text = typeof response.text === 'function' ? await response.text() : '';
    if (typeof text === 'string' && new TextEncoder().encode(text).byteLength > maxBytes) {
        throw onOversize();
    }
    return typeof text === 'string' ? text : '';
}
/**
 * Fetch one page of MOSS voices. The API key is only sent in the
 * Authorization header (never in the URL/query/logs) and is never echoed in
 * errors.
 */
export async function fetchMossVoices(options) {
    const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    if (typeof fetchFn !== 'function')
        throw voicesError('voices-unavailable', '当前运行环境没有可用的 fetch。');
    let target;
    try {
        target = new URL(options.url);
    }
    catch {
        throw voicesError('voices-unavailable', 'MOSS 音色列表地址无效。');
    }
    if (options.limit !== undefined)
        target.searchParams.set('limit', String(options.limit));
    if (options.offset !== undefined)
        target.searchParams.set('offset', String(options.offset));
    if (options.after !== undefined && options.after.length > 0)
        target.searchParams.set('after', options.after);
    let response;
    try {
        response = await fetchFn(target.toString(), {
            method: 'GET',
            headers: { Authorization: `Bearer ${options.apiKey}`, Accept: 'application/json' },
            ...(options.signal ? { signal: options.signal } : {}),
        });
    }
    catch (error) {
        throw voicesError('voices-unavailable', `请求 MOSS 音色列表失败：${errorMessage(error)}`);
    }
    if (!response.ok) {
        // Do not read an unbounded error body: cancel it when possible.
        try {
            const stream = response.body;
            if (stream !== undefined && stream !== null && typeof stream.cancel === 'function') {
                const cancelled = stream.cancel();
                if (cancelled !== undefined && typeof cancelled.catch === 'function')
                    cancelled.catch(() => undefined);
            }
        }
        catch {
            /* ignore */
        }
        if (response.status === 401 || response.status === 403) {
            throw voicesError('invalid-moss-key', `MOSS 拒绝了音色列表请求（HTTP ${response.status}）：请检查 MOSS API Key 是否有效。`);
        }
        throw voicesError('voices-unavailable', `MOSS 音色列表请求失败（HTTP ${response.status}）。`);
    }
    let text = '';
    try {
        text = await readResponseTextBounded(response, MAX_VOICES_RESPONSE_BYTES);
    }
    catch (error) {
        if (isRecord(error) && typeof error.code === 'string' && error.code.startsWith(CODE_PREFIX))
            throw error;
        throw voicesError('voices-unavailable', `读取 MOSS 音色列表响应失败：${errorMessage(error)}`);
    }
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        throw voicesError('voices-unavailable', 'MOSS 音色列表返回了无法解析的响应。');
    }
    if (!isRecord(body))
        throw voicesError('voices-unavailable', 'MOSS 音色列表响应格式无效。');
    const rawList = Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.voices)
            ? body.voices
            : Array.isArray(body.items)
                ? body.items
                : [];
    const data = [];
    for (const entry of rawList) {
        if (typeof entry === 'string' && entry.length > 0) {
            data.push({ id: entry, name: entry });
            continue;
        }
        if (!isRecord(entry))
            continue;
        const id = entry.id ?? entry.voice_id ?? entry.voiceId ?? entry.name;
        if (typeof id !== 'string' || id.length === 0)
            continue;
        const name = typeof entry.name === 'string' && entry.name.length > 0
            ? entry.name
            : (typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : id);
        data.push({ id, name });
    }
    const hasMore = typeof body.has_more === 'boolean' ? body.has_more : body.hasMore === true;
    const rawNext = body.next_cursor ?? body.nextCursor ?? null;
    return { data, has_more: hasMore, next_cursor: typeof rawNext === 'string' && rawNext.length > 0 ? rawNext : null };
}
/* -------------------------------------------------------------------------- */
/* MOSS TTS voice preview (POST /v1/audio/speech)                             */
/* -------------------------------------------------------------------------- */
/*
 * The settings page lets the owner LISTEN to a voice before saving it. That is
 * an independent, short, one-shot TTS call: it never touches the live call or
 * its `change_voice` state machine. Only existing voices can be previewed —
 * voice design/generation is a separate, later feature.
 *
 * Billing note: MOSS TTS is metered per character (¥0.20 / 10k chars at the
 * time of writing), so the manager caches successful previews for 5 minutes
 * and serializes all upstream preview requests (global concurrency 1).
 */
/** Official MOSS speech-synthesis endpoint used ONLY by the settings-page preview. */
export const MOSS_SPEECH_URL = 'https://api.mosi.cn/v1/audio/speech';
/** Preferred preview model (stable ID); the fallback is retried once when a voice/model is rejected. */
export const MOSS_PREVIEW_MODEL = 'moss-tts-2.0-flash-preview';
export const MOSS_PREVIEW_FALLBACK_MODEL = 'moss-tts-1.0-pro';
/** Default short Chinese preview sentence when the client does not send `text`. */
export const DEFAULT_VOICE_PREVIEW_TEXT = '你好，我是你的语音助理，很高兴认识你！';
export const VOICE_PREVIEW_MAX_TEXT_CHARS = 100;
export const VOICE_PREVIEW_MAX_VOICE_ID_CHARS = 128;
export const VOICE_PREVIEW_SAMPLE_RATE = 24000;
export const VOICE_PREVIEW_MIME_TYPE = 'audio/mpeg';
/** Hard cap on one synthesized preview (200 KiB); a short mp3 sentence is far below it. */
export const MAX_VOICE_PREVIEW_AUDIO_BYTES = 200 * 1024;
/** Default deadline for one preview RPC (both model attempts included). */
export const VOICE_PREVIEW_TIMEOUT_MS = 15_000;
/** How long a successful preview is cached per (voiceId, text) to avoid duplicate billing. */
export const VOICE_PREVIEW_CACHE_TTL_MS = 5 * 60_000;
/** Upper bound on cached previews kept in memory (oldest insertion evicted first). */
export const VOICE_PREVIEW_MAX_CACHE_ENTRIES = 64;
/** Cap for an upstream error body, so a broken endpoint cannot stream unbounded JSON at us. */
const MAX_PREVIEW_ERROR_BODY_BYTES = 16 * 1024;
/**
 * Validate `voices.preview` inputs. `voiceId` is required (non-empty, <=128
 * chars, no control characters); `text` is optional (defaults to the short
 * Chinese sentence), trimmed and limited to 100 characters (code points).
 */
export function normalizeVoicePreviewInput(voiceIdRaw, textRaw) {
    if (typeof voiceIdRaw !== 'string')
        throw voicesError('bad-request', 'voiceId 必须是非空字符串。');
    const voiceId = voiceIdRaw.trim();
    if (voiceId.length === 0)
        throw voicesError('bad-request', 'voiceId 必须是非空字符串。');
    if (Array.from(voiceId).length > VOICE_PREVIEW_MAX_VOICE_ID_CHARS) {
        throw voicesError('bad-request', `voiceId 过长（上限 ${VOICE_PREVIEW_MAX_VOICE_ID_CHARS} 字符）。`);
    }
    if (/[\u0000-\u001f\u007f]/u.test(voiceId))
        throw voicesError('bad-request', 'voiceId 不能包含控制字符。');
    let text;
    if (textRaw === undefined || textRaw === null)
        text = DEFAULT_VOICE_PREVIEW_TEXT;
    else if (typeof textRaw !== 'string')
        throw voicesError('bad-request', 'text 必须是字符串。');
    else
        text = textRaw.trim();
    if (text.length === 0)
        throw voicesError('bad-request', '试听文本不能为空。');
    if (Array.from(text).length > VOICE_PREVIEW_MAX_TEXT_CHARS) {
        throw voicesError('bad-request', `试听文本过长（上限 ${VOICE_PREVIEW_MAX_TEXT_CHARS} 字符）。`);
    }
    return { voiceId, text };
}
function previewFailure(code, message, extra = {}) {
    const error = voicesError(code, message);
    if (extra.upstreamCode !== undefined)
        error.upstreamCode = extra.upstreamCode;
    if (extra.status !== undefined)
        error.status = extra.status;
    if (extra.kind !== undefined)
        error.kind = extra.kind;
    return error;
}
function isPreviewFailure(error) {
    if (!(error instanceof Error))
        return false;
    const code = error.code;
    return typeof code === 'string' && code.startsWith(CODE_PREFIX);
}
/** Defense in depth: never echo the MOSS API key back, even if an upstream body contains it. */
function redactSecret(text, secret) {
    if (typeof text !== 'string' || text.length === 0)
        return '';
    if (typeof secret !== 'string' || secret.length === 0)
        return text;
    return text.split(secret).join('***');
}
function parseJsonLoose(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/** Pull a short machine code + human message out of an upstream JSON (or plain text) error body. */
function extractUpstreamError(body) {
    if (typeof body === 'string') {
        return { code: '', message: body.replace(/\s+/gu, ' ').trim().slice(0, 160) };
    }
    if (!isRecord(body))
        return { code: '', message: '' };
    const nested = isRecord(body.error)
        ? body.error
        : (isRecord(body.data) && isRecord(body.data.error) ? body.data.error : body);
    const rawCode = nested.code ?? nested.type ?? body.code ?? '';
    let rawMessage = nested.message ?? body.message ?? body.msg ?? '';
    if (typeof body.error === 'string' && typeof rawMessage !== 'string')
        rawMessage = body.error;
    else if (typeof body.error === 'string' && String(rawMessage).length === 0)
        rawMessage = body.error;
    const code = typeof rawCode === 'string' ? rawCode.replace(/[^A-Za-z0-9_.:-]/gu, '').slice(0, 64) : '';
    const message = typeof rawMessage === 'string' ? rawMessage.replace(/\s+/gu, ' ').trim().slice(0, 160) : '';
    return { code, message };
}
function upstreamDetail(code, message) {
    const suffix = `${code.length > 0 ? `，${code}` : ''}${message.length > 0 ? `：${message}` : ''}`;
    return suffix.length > 0 ? `（${suffix.slice(1)}）` : '';
}
/**
 * Map one upstream failure to a stable preview error code. HTTP 400/404/422
 * (or an error object inside a 200 JSON response) is treated as a voice/model
 * rejection so the caller can retry once with the fallback model; 401/403 is
 * always an invalid MOSS key; everything else is a generic TTS failure.
 */
function previewUpstreamFailure(status, info, apiKey) {
    const code = info.code.slice(0, 64);
    const message = redactSecret(info.message.slice(0, 160), apiKey);
    if (status === 401 || status === 403) {
        return previewFailure('invalid-moss-key', `MOSS 拒绝了试听请求（HTTP ${status}）：请检查 MOSS API Key 是否有效。`, {
            status,
            upstreamCode: code,
            kind: 'other',
        });
    }
    const label = status === 200 ? '试听响应' : `HTTP ${status}`;
    const suffix = upstreamDetail(code, message);
    const lowerCode = code.toLowerCase();
    const lowerMessage = message.toLowerCase();
    const modelHint = /model/u.test(lowerCode)
        || (/模型/u.test(message) && /(不可用|不存在|不支持|无权)/u.test(message))
        || (/model/u.test(lowerMessage) && /(unavailable|not found|unsupported|not supported|unknown|invalid)/u.test(lowerMessage));
    const voiceHint = /voice/u.test(lowerCode) || /音色/u.test(message) || /voice/u.test(lowerMessage);
    if (status === 400 || status === 404 || status === 422 || status === 200) {
        if (modelHint && !voiceHint) {
            return previewFailure('tts-failed', `MOSS 试听模型不可用（${label}${suffix}）。`, { status, upstreamCode: code, kind: 'model' });
        }
        if (voiceHint || status !== 200) {
            return previewFailure('voice-unavailable', `MOSS 试听音色不可用或请求被拒（${label}${suffix}）。`, { status, upstreamCode: code, kind: 'voice' });
        }
    }
    return previewFailure('tts-failed', `MOSS 试听合成失败（${label}${suffix}）。`, { status, upstreamCode: code, kind: 'other' });
}
function extractPreviewBase64(body) {
    const candidates = [body.b64_json, body.audio_base64, body.audioBase64];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.length > 0)
            return candidate;
    }
    const data = Array.isArray(body.data) ? body.data : [];
    for (const entry of data) {
        if (!isRecord(entry))
            continue;
        for (const key of ['b64_json', 'audio_base64', 'audioBase64']) {
            const candidate = entry[key];
            if (typeof candidate === 'string' && candidate.length > 0)
                return candidate;
        }
    }
    return null;
}
/** Read a response body as bytes with a hard cap (streams when possible, falls back to arrayBuffer). */
async function readResponseBytesBounded(response, maxBytes) {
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
                        const cancelled = reader.cancel?.();
                        if (cancelled !== undefined && typeof cancelled.catch === 'function')
                            cancelled.catch(() => undefined);
                    }
                    catch {
                        /* ignore */
                    }
                    throw previewFailure('tts-failed', `试听音频超过 ${maxBytes} 字节上限，已拒绝。`, { kind: 'other' });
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
        return merged;
    }
    if (typeof response.arrayBuffer === 'function') {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > maxBytes) {
            throw previewFailure('tts-failed', `试听音频超过 ${maxBytes} 字节上限，已拒绝。`, { kind: 'other' });
        }
        return bytes;
    }
    return new Uint8Array(0);
}
/**
 * One POST /v1/audio/speech attempt for one model. The API key only travels in
 * the Authorization header — never in the URL, the body, or an error message.
 */
async function requestVoicePreviewOnce(params) {
    const { fetchFn, target, apiKey, model, voiceId, text, sampleRate, maxBytes, signal } = params;
    let response;
    try {
        response = await fetchFn(target, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: VOICE_PREVIEW_MIME_TYPE,
            },
            body: JSON.stringify({
                model,
                input: text,
                voice: voiceId,
                response_format: 'mp3',
                sample_rate: sampleRate,
            }),
            signal,
        });
    }
    catch (error) {
        if (signal.aborted)
            throw error;
        throw previewFailure('tts-failed', `请求 MOSS 语音合成失败：${redactSecret(errorMessage(error), apiKey)}`, { kind: 'other' });
    }
    if (!response.ok) {
        let info = { code: '', message: '' };
        try {
            const bodyText = await readResponseTextBounded(response, MAX_PREVIEW_ERROR_BODY_BYTES, () => previewFailure('tts-failed', 'MOSS 试听错误响应过大。', { kind: 'other' }));
            info = extractUpstreamError(parseJsonLoose(bodyText) ?? bodyText);
        }
        catch {
            /* best-effort: an unreadable error body must not mask the HTTP status */
        }
        if (signal.aborted)
            throw previewFailure('cancelled', '试听请求已取消。');
        throw previewUpstreamFailure(response.status, info, apiKey);
    }
    const contentType = typeof response.headers?.get === 'function' ? (response.headers.get('content-type') ?? '').toLowerCase() : '';
    const success = (bytes) => ({
        audioBase64: Buffer.from(bytes).toString('base64'),
        mimeType: VOICE_PREVIEW_MIME_TYPE,
        sampleRate,
        model,
    });
    if (contentType.includes('json') || contentType.startsWith('text/')) {
        // With response_format=mp3 + Accept: audio/mpeg the success path is binary;
        // a JSON body here is either an error-in-200 or a base64 envelope.
        let bodyText = '';
        try {
            bodyText = await readResponseTextBounded(response, maxBytes, () => previewFailure('tts-failed', `MOSS 试听响应超过 ${maxBytes} 字节上限，已拒绝。`, { kind: 'other' }));
        }
        catch (error) {
            if (isPreviewFailure(error))
                throw error;
            if (signal.aborted)
                throw error;
            throw previewFailure('tts-failed', `读取 MOSS 试听响应失败：${redactSecret(errorMessage(error), apiKey)}`, { kind: 'other' });
        }
        const parsed = parseJsonLoose(bodyText);
        if (isRecord(parsed)) {
            const base64 = extractPreviewBase64(parsed);
            if (base64 !== null) {
                const clean = base64.replace(/\s+/gu, '');
                if (/^[A-Za-z0-9+/]+={0,2}$/u.test(clean)) {
                    const bytes = Buffer.from(clean, 'base64');
                    const decoded = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                    if (decoded.byteLength > maxBytes) {
                        throw previewFailure('tts-failed', `试听音频超过 ${maxBytes} 字节上限，已拒绝。`, { kind: 'other' });
                    }
                    if (decoded.byteLength > 0)
                        return success(decoded);
                }
            }
            const info = extractUpstreamError(parsed);
            if (info.code.length > 0 || info.message.length > 0)
                throw previewUpstreamFailure(200, info, apiKey);
        }
        throw previewFailure('tts-failed', 'MOSS 试听接口返回了非音频内容（JSON/文本），无法播放。', { kind: 'other' });
    }
    let bytes;
    try {
        bytes = await readResponseBytesBounded(response, maxBytes);
    }
    catch (error) {
        if (isPreviewFailure(error))
            throw error;
        if (signal.aborted)
            throw error;
        throw previewFailure('tts-failed', `读取 MOSS 试听音频失败：${redactSecret(errorMessage(error), apiKey)}`, { kind: 'other' });
    }
    if (bytes.byteLength === 0)
        throw previewFailure('tts-failed', 'MOSS 试听接口返回了空的音频响应。', { kind: 'other' });
    return success(bytes);
}
function previewAbortError() {
    const error = new Error('aborted');
    error.name = 'AbortError';
    return error;
}
/** Reject as soon as `signal` aborts, even when the wrapped promise never settles (timeout guarantee). */
function abortablePreview(promise, signal) {
    if (signal.aborted)
        return Promise.reject(signal.reason instanceof Error ? signal.reason : previewAbortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : previewAbortError());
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
/**
 * Synthesize one short preview through MOSS TTS and return the audio as
 * base64. Tries `moss-tts-2.0-flash-preview` first and retries ONCE with
 * `moss-tts-1.0-pro` when the first model rejects the voice (or the model
 * itself). Failures surface as stable codes: `invalid-moss-key`,
 * `voice-unavailable`, `tts-failed`, `timeout` (plus `cancelled` when the
 * caller aborts and `bad-request` for invalid inputs).
 */
export async function fetchMossVoicePreview(options) {
    if (options === null || typeof options !== 'object')
        throw previewFailure('bad-request', '试听参数无效。');
    const input = normalizeVoicePreviewInput(options.voiceId, options.text);
    const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    if (apiKey.length === 0)
        throw previewFailure('invalid-moss-key', 'MOSS API Key 为空，请先在凭据设置中录入 MOSS_LIVE_API_KEY。');
    const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
    if (typeof fetchFn !== 'function')
        throw previewFailure('tts-failed', '当前运行环境没有可用的 fetch，无法合成试听音频。');
    let target;
    try {
        target = new URL(options.url ?? MOSS_SPEECH_URL);
    }
    catch {
        throw previewFailure('tts-failed', 'MOSS 语音合成地址无效。');
    }
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : VOICE_PREVIEW_TIMEOUT_MS;
    const sampleRate = typeof options.sampleRate === 'number' && Number.isFinite(options.sampleRate) && options.sampleRate > 0
        ? Math.floor(options.sampleRate)
        : VOICE_PREVIEW_SAMPLE_RATE;
    const maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : MAX_VOICE_PREVIEW_AUDIO_BYTES;
    const requestedModels = Array.isArray(options.models) && options.models.length > 0
        ? options.models
        : [MOSS_PREVIEW_MODEL, MOSS_PREVIEW_FALLBACK_MODEL];
    const models = requestedModels.filter((model) => typeof model === 'string' && model.length > 0).slice(0, 2);
    if (models.length === 0)
        throw previewFailure('tts-failed', '没有可用的 MOSS 试听模型。');
    const timeoutFailure = () => previewFailure('timeout', `试听超时（${Math.round(timeoutMs / 100) / 10} 秒）：MOSS 未在规定时间内返回音频，请稍后重试。`, { kind: 'other' });
    const external = options.signal;
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => {
        controller.abort(external?.reason);
    };
    if (external) {
        if (external.aborted)
            controller.abort(external.reason);
        else
            external.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('voice preview timed out'));
    }, timeoutMs);
    timer.unref?.();
    try {
        let lastFailure;
        for (let index = 0; index < models.length; index += 1) {
            const model = models[index];
            if (external?.aborted)
                throw previewFailure('cancelled', '试听请求已取消。');
            if (timedOut)
                throw timeoutFailure();
            try {
                const attempt = requestVoicePreviewOnce({
                    fetchFn,
                    target: target.toString(),
                    apiKey,
                    model,
                    voiceId: input.voiceId,
                    text: input.text,
                    sampleRate,
                    maxBytes,
                    signal: controller.signal,
                });
                // If the abort race wins, the abandoned attempt must not surface as an unhandled rejection.
                attempt.catch(() => undefined);
                return await abortablePreview(attempt, controller.signal);
            }
            catch (error) {
                if (timedOut)
                    throw timeoutFailure();
                if (external?.aborted)
                    throw previewFailure('cancelled', '试听请求已取消。');
                lastFailure = error;
                const kind = isRecord(error) && typeof error.kind === 'string' ? error.kind : '';
                const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
                const retryable = kind === 'voice' || kind === 'model' || code === `${CODE_PREFIX}voice-unavailable`;
                if (index < models.length - 1 && retryable)
                    continue;
                throw error;
            }
        }
        throw lastFailure ?? previewFailure('tts-failed', 'MOSS 试听合成失败。', { kind: 'other' });
    }
    finally {
        clearTimeout(timer);
        external?.removeEventListener('abort', onExternalAbort);
    }
}
/** Default size of the in-memory recent-transcript ring buffer. */
export const RECENT_TRANSCRIPT_LIMIT = 50;
/** Hard per-entry text cap kept in the recent-transcript ring buffer (L4). */
export const RECENT_TRANSCRIPT_MAX_TEXT_CHARS = 4096;
export class ControlPlane {
    manager;
    audioTickets;
    transcriptLimit;
    /** Stable token-admin adapter so concurrent auto-token rounds share one single-flight key (L3). */
    tokenAdmin;
    /** Injected read-only catalog provider; undefined until the Host wires one. */
    directToolsCatalog;
    /** Newest-last, bounded in-memory tail of `manager.onTranscript` lines. */
    recentTranscript = [];
    /** Parallel to `recentTranscript`: internal `runId` used only to coalesce versions of one reply. */
    recentTranscriptRunIds = [];
    /**
     * Internal call id of the lines currently held in `recentTranscript`.
     * Captions belong to one call: a line whose `callId` differs from this one
     * clears the whole ring before being recorded (defence in depth for a
     * missed/out-of-order state notification).
     */
    recentTranscriptCallId;
    disposeTranscript;
    disposeState;
    constructor(manager, options = {}) {
        this.manager = manager;
        this.audioTickets = options.audioTickets ?? defaultAudioTicketStore;
        this.directToolsCatalog = typeof options.directToolsCatalog === 'function'
            ? options.directToolsCatalog
            : undefined;
        const rawLimit = options.transcriptLimit;
        this.transcriptLimit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 500
            ? rawLimit
            : RECENT_TRANSCRIPT_LIMIT;
        this.tokenAdmin = {
            listTokens: async () => {
                const listed = await manager.listTokens();
                return isRecord(listed) && Array.isArray(listed.tokens) ? listed.tokens : [];
            },
            createToken: async (label) => manager.createToken(label),
        };
        let dispose;
        try {
            dispose = typeof manager.onTranscript === 'function'
                ? manager.onTranscript((line) => this.recordTranscript(line))
                : undefined;
        }
        catch {
            dispose = undefined;
        }
        this.disposeTranscript = typeof dispose === 'function' ? dispose : () => undefined;
        // Captions belong to one call. Clear the ring as soon as the manager
        // leaves/enters a call boundary (connecting = new call, idle/offline/error
        // = old call over) instead of waiting for the first caption of the next
        // call, so the overlay never shows the previous call in between.
        let disposeState;
        try {
            disposeState = typeof manager.onStateChange === 'function'
                ? manager.onStateChange((state) => {
                    if (state === 'connecting' || state === 'idle' || state === 'offline' || state === 'error') {
                        this.resetTranscripts();
                    }
                })
                : undefined;
        }
        catch {
            disposeState = undefined;
        }
        this.disposeState = typeof disposeState === 'function' ? disposeState : () => undefined;
    }
    /** Stop recording transcript lines (the manager also clears listeners on dispose). */
    dispose() {
        try {
            this.disposeTranscript();
        }
        catch {
            /* ignore */
        }
        try {
            this.disposeState();
        }
        catch {
            /* ignore */
        }
    }
    /**
     * Drop every cached caption. Called on call-boundary state transitions and
     * whenever an internal TranscriptEvent carries a different callId.
     */
    resetTranscripts() {
        this.recentTranscript.length = 0;
        this.recentTranscriptRunIds.length = 0;
        this.recentTranscriptCallId = undefined;
    }
    /** Snapshot of the recent captions (oldest first). */
    getRecentTranscript() {
        return this.recentTranscript.map((entry) => ({ ...entry }));
    }
    recordTranscript(line) {
        if (!isRecord(line))
            return;
        if (typeof line.role !== 'string' || line.role.length === 0)
            return;
        if (typeof line.text !== 'string' || line.text.length === 0)
            return;
        const at = typeof line.at === 'number' && Number.isFinite(line.at) ? line.at : Date.now();
        const role = line.role.slice(0, 32);
        const text = line.text.length > RECENT_TRANSCRIPT_MAX_TEXT_CHARS
            ? line.text.slice(0, RECENT_TRANSCRIPT_MAX_TEXT_CHARS)
            : line.text;
        // Captions are scoped to one call. The internal `callId` never reaches the
        // wire/snapshot, but a change proves these are lines from another call:
        // drop the whole ring first so a new-call draft (revision 0) with the same
        // raw turn can never be swallowed by an old call's confirmed row (or
        // overwrite it in place).
        const callId = typeof line.callId === 'string' && line.callId.length > 0 ? line.callId : undefined;
        if (callId !== undefined && callId !== this.recentTranscriptCallId) {
            this.resetTranscripts();
            this.recentTranscriptCallId = callId;
        }
        const turn = typeof line.turn === 'string' && line.turn.trim().length > 0 && line.turn.length <= 64
            ? line.turn
            : undefined;
        const revision = typeof line.revision === 'number' && Number.isSafeInteger(line.revision) && line.revision >= 0
            ? line.revision
            : undefined;
        // User input turns: every updated draft / done / revised frame of one turn
        // is the SAME conversation entry. Replace it in place (original position
        // kept) regardless of `at`, so a revised or longer done text can never
        // create a second dialogue row.
        //
        // L4: revision is authoritative, matching store.readTranscript's fold:
        // the highest revision wins, so a late lower-revision line never rolls the
        // live caption back (it is ignored here, exactly as the JSONL fold ignores
        // it on disk). When either side lacks a revision, or revisions are equal,
        // the later-arriving line wins as before.
        if (role === 'user' && turn !== undefined) {
            for (let index = this.recentTranscript.length - 1; index >= 0; index -= 1) {
                const entry = this.recentTranscript[index];
                if (entry !== undefined && entry.role === role && entry.turn === turn) {
                    const previousRevision = typeof entry.revision === 'number' ? entry.revision : undefined;
                    if (previousRevision !== undefined && revision !== undefined && revision < previousRevision)
                        return;
                    const next = {
                        role,
                        text,
                        at,
                        turn,
                        ...(revision !== undefined ? { revision } : {}),
                    };
                    this.recentTranscript[index] = next;
                    return;
                }
            }
            this.recentTranscript.push({ role, text, at, turn, ...(revision !== undefined ? { revision } : {}) });
            this.recentTranscriptRunIds.push(undefined);
            while (this.recentTranscript.length > this.transcriptLimit) {
                this.recentTranscript.shift();
                this.recentTranscriptRunIds.shift();
            }
            return;
        }
        // Defensive upsert: all versions of one assistant reply share a runId and
        // the same stable `at`. The manager now pushes only the finalized caption,
        // but if multiple versions ever reach this ring buffer again (e.g. a
        // replayed draft), overwrite the existing row in place instead of stacking
        // duplicate captions for the same reply.
        const runId = typeof line.runId === 'string' && line.runId.length > 0 ? line.runId : undefined;
        if (runId !== undefined) {
            for (let index = this.recentTranscript.length - 1; index >= 0; index -= 1) {
                const entry = this.recentTranscript[index];
                if (entry !== undefined && entry.role === role && entry.at === at && this.recentTranscriptRunIds[index] === runId) {
                    const existing = this.recentTranscript[index];
                    this.recentTranscript[index] = {
                        ...existing,
                        role,
                        text,
                        at,
                        ...(revision !== undefined ? { revision } : {}),
                    };
                    return;
                }
            }
        }
        this.recentTranscript.push({
            role,
            text,
            at,
            ...(turn !== undefined ? { turn } : {}),
            ...(revision !== undefined ? { revision } : {}),
        });
        this.recentTranscriptRunIds.push(runId);
        while (this.recentTranscript.length > this.transcriptLimit) {
            this.recentTranscript.shift();
            this.recentTranscriptRunIds.shift();
        }
    }
    async handle(endpoint, payload, signal, peer) {
        // Every endpoint on this channel is sensitive (sessions, credentials,
        // tokens, call control): owner-only, no exceptions.
        if (!isRecord(peer) || !isRecord(peer.principal) || peer.principal.kind !== 'owner') {
            return failure('forbidden', '仅 DSH owner 可以访问 dsh-moss-concertante 控制面。');
        }
        if (signal?.aborted)
            return failure('cancelled', '请求已取消。');
        const name = typeof endpoint === 'string' ? endpoint.trim().replace(/^\/+/, '') : '';
        const m = this.manager;
        try {
            await m.ensureReady();
            switch (name) {
                case 'state': {
                    const state = await m.getState();
                    // A5: live captions. `getState()` is owned by the manager (which does
                    // not cache transcript lines); the control plane subscribes to
                    // `onTranscript` and attaches the newest 50 finalized lines here.
                    return success({ ...state, recentTranscript: this.recentTranscript.map((entry) => ({ ...entry })) });
                }
                case 'audio.ticket': {
                    // A4: owner-only, short-lived, single-use ticket for the loopback
                    // gateway audio WebSocket. The plaintext gateway token is never
                    // handed to the browser.
                    const issued = this.audioTickets.issue();
                    const runtime = getGatewayRuntime();
                    return success({
                        ticket: issued.ticket,
                        expiresAt: issued.expiresAt,
                        ttlMs: issued.ttlMs,
                        port: runtime.port,
                        running: runtime.running,
                        path: '/audio',
                        loopbackOnly: true,
                    });
                }
                case 'gateway.candidates': {
                    // A6: Tailscale address candidates from os.networkInterfaces() plus
                    // the gateway's live bound state. `autoToken` is the one-time
                    // plaintext of a first-run automatically generated token (if any):
                    // taking it here clears it from memory.
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const runtime = getGatewayRuntime();
                    let settingsGateway = null;
                    try {
                        const view = await m.getSettingsView();
                        if (isRecord(view) && isRecord(view.settings) && isRecord(view.settings.gateway)) {
                            settingsGateway = view.settings.gateway;
                        }
                    }
                    catch {
                        settingsGateway = null;
                    }
                    // L2: do not consume the pending plaintext if the caller already
                    // aborted while we were awaiting the settings view.
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    let candidates = [];
                    try {
                        candidates = detectTailscaleCandidates();
                    }
                    catch {
                        candidates = [];
                    }
                    const peeked = peekPendingAutoToken();
                    const configuredAddress = typeof settingsGateway?.tailscaleAddress === 'string' && settingsGateway.tailscaleAddress.length > 0
                        ? settingsGateway.tailscaleAddress
                        : null;
                    const value = {
                        candidates,
                        port: runtime.port !== null
                            ? runtime.port
                            : (typeof settingsGateway?.port === 'number' ? settingsGateway.port : null),
                        running: runtime.running,
                        addresses: runtime.addresses.map((entry) => ({ ...entry })),
                        tailscaleEnabled: runtime.running ? runtime.tailscaleEnabled : settingsGateway?.tailscaleEnabled === true,
                        tailscaleAddress: runtime.running ? runtime.tailscaleAddress : configuredAddress,
                        autoToken: peeked !== null ? { token: peeked.token, record: { ...peeked.record } } : null,
                    };
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    // Only now that the response is built and not cancelled do we take
                    // (and clear) the pending plaintext.
                    const autoToken = peeked !== null ? takePendingAutoToken() : null;
                    if (autoToken !== null)
                        value.autoToken = { token: autoToken.token, record: { ...autoToken.record } };
                    return success(value);
                }
                case 'call.start': {
                    const p = record(payload);
                    const sessionId = typeof p.sessionId === 'string' && p.sessionId.trim().length > 0 ? p.sessionId.trim() : undefined;
                    return success(await m.startCall(sessionId ? { sessionId } : {}));
                }
                case 'call.stop': {
                    // M-3: optional expectedEpoch binds the stop to the call generation
                    // the caller saw; a mismatch is rejected with reason 'epoch-mismatch'.
                    const p = record(payload);
                    let expectedEpoch;
                    if (p.expectedEpoch !== undefined && p.expectedEpoch !== null) {
                        if (typeof p.expectedEpoch !== 'number' || !Number.isInteger(p.expectedEpoch) || p.expectedEpoch < 0) {
                            badRequest('expectedEpoch 必须是非负整数。');
                        }
                        expectedEpoch = p.expectedEpoch;
                    }
                    return success(expectedEpoch !== undefined ? await m.stopCall({ expectedEpoch }) : await m.stopCall());
                }
                case 'call.mute': {
                    // Explicit GLOBAL mute LAYER for legacy desktop UIs: sets/clears the
                    // layer for every current and future gateway connection through the
                    // manager's registered handler. It never clears an explicit
                    // per-connection mute set by a client's own audio-WS `mute` frame;
                    // effective uplink mute is globalMuted || explicitMuted. The RPC
                    // state mirrors the same gateway-reported global layer and summary.
                    const p = record(payload);
                    if (p.muted !== undefined && typeof p.muted !== 'boolean')
                        badRequest('muted 必须是布尔值。');
                    const muted = m.setMuted(typeof p.muted === 'boolean' ? p.muted : !m.isMuted());
                    return success({ muted, scope: 'all' });
                }
                case 'call.interrupt':
                    return success(m.interruptPlayback());
                case 'sessions.list':
                    return success(await m.listSessions(signal));
                case 'sessions.select': {
                    const p = record(payload);
                    if (p.sessionId === null) {
                        await m.setCurrentTarget(null);
                        return success({ target: null });
                    }
                    if (typeof p.sessionId !== 'string' || p.sessionId.trim().length === 0) {
                        return failure('bad-request', 'sessionId 必须是非空字符串或 null。');
                    }
                    await m.setCurrentTarget(p.sessionId.trim());
                    return success({ target: m.getTargetInfo() });
                }
                case 'tasks.list': {
                    const p = record(payload);
                    const taskId = typeof p.taskId === 'string' && p.taskId.trim().length > 0 ? p.taskId.trim() : undefined;
                    return success(await m.listTasks(taskId));
                }
                case 'settings.get':
                    return success(await m.getSettingsView());
                case 'directTools.catalog': {
                    // Read-only catalog RPC. The provider is injected by the Host: when
                    // direct tools are disabled it builds the catalog from the unscoped
                    // tool list without creating an Agent or loading MCP tools; when
                    // enabled it may ensure its dedicated Agent and load on-demand MCP
                    // tools. No tool is executed for MOSS here.
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const provider = this.directToolsCatalog;
                    if (provider === undefined)
                        return success(notReadyDirectToolCatalog());
                    const catalog = await provider();
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    return success(catalog);
                }
                case 'settings.set': {
                    const p = record(payload);
                    const raw = p.settings !== undefined ? p.settings : p;
                    let consent;
                    if (typeof p.summarizerCloudConsent === 'boolean')
                        consent = p.summarizerCloudConsent;
                    else if (isRecord(raw) && typeof raw.summarizerCloudConsent === 'boolean')
                        consent = raw.summarizerCloudConsent;
                    // A6: remember whether Tailscale remote access was already enabled so
                    // a false->true transition can auto-create the first token.
                    let wasTailscaleEnabled = false;
                    try {
                        const before = await m.getSettingsView();
                        wasTailscaleEnabled = isRecord(before) && isRecord(before.settings) && isRecord(before.settings.gateway)
                            && before.settings.gateway.tailscaleEnabled === true;
                    }
                    catch {
                        wasTailscaleEnabled = false;
                    }
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const updated = await m.updateSettings(raw, consent);
                    const isTailscaleEnabled = isRecord(updated) && isRecord(updated.settings) && isRecord(updated.settings.gateway)
                        && updated.settings.gateway.tailscaleEnabled === true;
                    let autoToken = null;
                    if (isTailscaleEnabled && !wasTailscaleEnabled) {
                        try {
                            const created = await ensureActiveToken(this.tokenAdmin);
                            if (created !== null) {
                                autoToken = { token: created.token, record: { ...created.record } };
                                // L3: also hold the plaintext in the runtime pending slot so a
                                // lost/aborted settings.set response can still be recovered
                                // once through `gateway.candidates`.
                                setPendingAutoToken(created);
                            }
                        }
                        catch {
                            autoToken = null;
                        }
                    }
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    return success(isRecord(updated) && autoToken !== null ? { ...updated, autoToken } : updated);
                }
                case 'credentials.list':
                    return success(await m.listCredentials());
                case 'credentials.set': {
                    const p = record(payload);
                    return success(await m.setCredential(p.ref, p.value, p.allowBackendModelRead));
                }
                case 'credentials.delete': {
                    const p = record(payload);
                    return success(await m.deleteCredential(p.ref));
                }
                case 'credentials.toggleBackendRead': {
                    const p = record(payload);
                    const allow = typeof p.allow === 'boolean' ? p.allow : (typeof p.enabled === 'boolean' ? p.enabled : undefined);
                    return success(await m.toggleBackendRead(p.ref, allow));
                }
                case 'credentials.dismissRequest': {
                    // Owner dismissed a "please enter credential <ref>" reminder in the
                    // overlay/settings UI. Saving the credential clears it host-side too.
                    const p = record(payload);
                    if (typeof p.ref !== 'string' || p.ref.length === 0 || p.ref.length > 128) {
                        return failure('bad-request', 'ref 必须是非空字符串（最长 128 字符）。');
                    }
                    const dismissed = typeof m.dismissCredentialRequest === 'function'
                        ? m.dismissCredentialRequest(p.ref) === true
                        : false;
                    return success({ ref: p.ref, dismissed });
                }
                case 'tokens.list': {
                    // Default hides revoked AND expired tokens (H-2) so the settings list
                    // does not grow without bound; `includeRevoked: true` keeps them
                    // available for audit (including expired ones). Consumed pairing
                    // records (already exchanged for a device token) are hidden by
                    // default too; each returned record carries `kind` ('device' |
                    // 'pairing') so the desktop can tell paired devices from pending QR
                    // tokens.
                    const p = record(payload);
                    if (p.includeRevoked !== undefined && typeof p.includeRevoked !== 'boolean') {
                        badRequest('includeRevoked 必须是布尔值。');
                    }
                    const includeRevoked = p.includeRevoked === true;
                    const listed = includeRevoked
                        ? await m.listTokens({ includeRevoked: true, includeExpired: true })
                        : await m.listTokens();
                    const all = isRecord(listed) && Array.isArray(listed.tokens) ? listed.tokens : [];
                    const now = Date.now();
                    const isExpired = (token) => typeof token.expiresAt === 'number' && Number.isFinite(token.expiresAt) && token.expiresAt <= now;
                    const isConsumedPairing = (token) => token.kind === 'pairing' && token.consumedAt !== undefined;
                    // Re-filter here too: fakes/older managers may ignore the options.
                    const tokens = includeRevoked
                        ? all
                        : all.filter((token) => token.revokedAt === undefined && !isExpired(token) && !isConsumedPairing(token));
                    return success({ tokens });
                }
                case 'tokens.create': {
                    const p = record(payload);
                    if (p.label !== undefined && typeof p.label !== 'string')
                        badRequest('label 必须是字符串。');
                    let kind = 'device';
                    if (p.kind !== undefined && p.kind !== null) {
                        if (p.kind !== 'device' && p.kind !== 'pairing')
                            badRequest("kind 必须是 'device' 或 'pairing'。");
                        kind = p.kind;
                    }
                    let ttlMs;
                    if (p.ttlMs !== undefined && p.ttlMs !== null) {
                        if (typeof p.ttlMs !== 'number' || !Number.isFinite(p.ttlMs) || p.ttlMs <= 0)
                            badRequest('ttlMs 必须是正数（毫秒）。');
                        ttlMs = p.ttlMs;
                    }
                    if (kind === 'pairing' && ttlMs === undefined)
                        badRequest("kind 为 'pairing' 时必须提供正整数 ttlMs。");
                    const createOptions = { kind };
                    if (ttlMs !== undefined)
                        createOptions.ttlMs = ttlMs;
                    const created = await m.createToken(p.label, createOptions);
                    // The plaintext token is returned exactly once, here; only its hash is stored.
                    return success({ token: created.token, record: created.record });
                }
                case 'tokens.revoke': {
                    const p = record(payload);
                    return success(await m.revokeToken(p.id));
                }
                case 'pairing.qrcode': {
                    // Owner-only: mint a fresh token and return the v1 pairing payload the
                    // settings page renders as a QR code (and the Android client scans).
                    // The plaintext token is returned here only; tokens.json keeps its hash.
                    const p = record(payload);
                    let requestedLabel;
                    if (p.label !== undefined && p.label !== null) {
                        if (typeof p.label !== 'string')
                            badRequest('label 必须是字符串。');
                        const trimmed = p.label.trim();
                        if (Array.from(trimmed).length > PAIRING_LABEL_MAX_CHARS) {
                            badRequest(`配对标签最长 ${PAIRING_LABEL_MAX_CHARS} 个字符。`);
                        }
                        if (/[\u0000-\u001f\u007f]/u.test(trimmed))
                            badRequest('label 不能包含控制字符。');
                        if (trimmed.length > 0)
                            requestedLabel = trimmed;
                    }
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    // H-2: pairing tokens are short-lived (default 15 min; optional
                    // owner-only ttlMs override within the documented bounds). The store
                    // rejects them at expiresAt and the settings page revokes them
                    // proactively when the QR modal closes / its 60 s timer fires.
                    let pairingTtlMs = PAIRING_TOKEN_TTL_MS;
                    if (p.ttlMs !== undefined && p.ttlMs !== null) {
                        const resolved = normalizePairingTokenTtlMs(p.ttlMs);
                        if (resolved === null) {
                            badRequest(`ttlMs 必须是 ${PAIRING_TOKEN_TTL_MIN_MS}..${PAIRING_TOKEN_TTL_MAX_MS} 之间的整数（毫秒）。`);
                        }
                        pairingTtlMs = resolved;
                    }
                    const label = requestedLabel ?? defaultPairingLabel();
                    const runtime = getGatewayRuntime();
                    let settingsGateway = null;
                    try {
                        const view = await m.getSettingsView();
                        if (isRecord(view) && isRecord(view.settings) && isRecord(view.settings.gateway)) {
                            settingsGateway = view.settings.gateway;
                        }
                    }
                    catch {
                        settingsGateway = null;
                    }
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const hostInfo = selectPairingHost(runtime, settingsGateway);
                    // Size-check with a placeholder of the real token length BEFORE minting:
                    // an oversized label must never leave an unusable orphan token behind.
                    const placeholder = {
                        v: PAIRING_VERSION,
                        host: hostInfo.host,
                        token: `mlg_${'A'.repeat(43)}`,
                        label,
                    };
                    const projectedBytes = pairingPayloadBytes(placeholder);
                    if (projectedBytes > PAIRING_MAX_PAYLOAD_BYTES) {
                        return failure('bad-request', `配对标签过长：配对内容需要 ${projectedBytes} 字节，二维码上限 ${PAIRING_MAX_PAYLOAD_BYTES} 字节；请缩短 label。`);
                    }
                    // Pairing tokens are a distinct kind: short-lived, one-time, accepted
                    // only by POST /pairing/redeem, where they are exchanged for a
                    // long-lived device token with the same label.
                    const created = await m.createToken(label, { ttlMs: pairingTtlMs, kind: 'pairing' });
                    if (signal?.aborted) {
                        // Cancelled while persisting: revoke best-effort so the pairing token
                        // is not left active even though its plaintext never reached anyone.
                        try {
                            await m.revokeToken(created.record.id);
                        }
                        catch { /* best effort */ }
                        return failure('cancelled', '请求已取消。');
                    }
                    const pairing = { v: PAIRING_VERSION, host: hostInfo.host, token: created.token, label };
                    const payloadText = pairingPayloadText(pairing);
                    const byteLength = pairingPayloadBytes(pairing);
                    if (byteLength > PAIRING_MAX_PAYLOAD_BYTES) {
                        // Defensive: the same-length placeholder passed, so this is unreachable.
                        try {
                            await m.revokeToken(created.record.id);
                        }
                        catch { /* best effort */ }
                        return failure('bad-request', '配对内容超出二维码容量，请缩短 label 后重试。');
                    }
                    return success({
                        payload: pairing,
                        payloadText,
                        record: created.record,
                        expiresAt: created.record.expiresAt,
                        ttlMs: pairingTtlMs,
                        redeemHint: PAIRING_REDEEM_HINT,
                        host: hostInfo.host,
                        hostSource: hostInfo.source,
                        label,
                        reachable: hostInfo.reachable,
                        warning: hostInfo.warning,
                        gateway: {
                            running: hostInfo.gatewayRunning,
                            port: hostInfo.port,
                            addresses: runtime.addresses.map((entry) => ({ ...entry })),
                        },
                        qr: {
                            version: qrVersionForByteLength(byteLength),
                            ecl: 'M',
                            byteLength,
                            maxBytes: PAIRING_MAX_PAYLOAD_BYTES,
                        },
                    });
                }
                case 'interaction.pending':
                    return success({ pending: m.pendingInteractionsForUi() });
                case 'interaction.answer': {
                    const p = record(payload);
                    if (typeof p.requestId !== 'string' || p.requestId.length === 0) {
                        return failure('bad-request', 'requestId 必须是非空字符串。');
                    }
                    return success(m.answerInteractionDetailed(p.requestId, p));
                }
                case 'voices.list': {
                    const p = record(payload);
                    const params = {};
                    if (p.limit !== undefined && p.limit !== null) {
                        if (typeof p.limit !== 'number' || !Number.isInteger(p.limit) || p.limit < 1 || p.limit > 100) {
                            badRequest('limit 必须是 1..100 的整数。');
                        }
                        params.limit = p.limit;
                    }
                    if (p.offset !== undefined && p.offset !== null) {
                        if (typeof p.offset !== 'number' || !Number.isInteger(p.offset) || p.offset < 0) {
                            badRequest('offset 必须是非负整数。');
                        }
                        params.offset = p.offset;
                    }
                    if (p.after !== undefined && p.after !== null) {
                        if (typeof p.after !== 'string')
                            badRequest('after 必须是字符串。');
                        if (p.after.length > 0)
                            params.after = p.after;
                    }
                    return success(await m.listVoices(params, signal));
                }
                case 'voices.verify': {
                    const p = record(payload);
                    const voiceId = p.voiceId !== undefined ? p.voiceId : p.voice;
                    return success(await m.verifyVoice(voiceId));
                }
                case 'voices.preview': {
                    // Independent one-shot TTS preview for the settings page (never
                    // touches the live call). The MOSS key stays Host-side; the response
                    // carries only base64 audio + metadata.
                    const p = record(payload);
                    const voiceId = p.voiceId !== undefined ? p.voiceId : p.voice;
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const preview = await m.previewVoice(voiceId, p.text, signal);
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    return success(preview);
                }
                case 'mossLlm.preflight': {
                    // Read-only text-model connectivity check (GET /models + one minimal
                    // JSON chat). Owner-only via the guard above; the result is pure
                    // metadata (no key, prompt or model output). Never touches the live
                    // call and never appends a spoken frame.
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    const result = await m.runMossLlmPreflight();
                    if (signal?.aborted)
                        return failure('cancelled', '请求已取消。');
                    return success(result);
                }
                case 'mossLlm.status': {
                    // Last completed preflight (in memory), or `{ ok:false, errorCode:'not-run' }`.
                    return success(m.getMossLlmStatus());
                }
                default:
                    return failure('unknown-endpoint', `未知控制端点：${name || '(empty)'}。`);
            }
        }
        catch (error) {
            if (signal?.aborted)
                return failure('cancelled', '请求已取消。');
            return toFailure(error);
        }
    }
}
//# sourceMappingURL=rpc.js.map