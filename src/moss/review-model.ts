/**
 * Shared review-model foundation for the two LLM review features
 * (dispatch watchdog review and pre-voice dedup/summary filtering).
 *
 * This module only wraps the MOSS text-model client and normalizes its
 * results. It is wired into the dispatch-watchdog review callback and the
 * pre-voice dedup/summary filter: those callers decide when to call it (and
 * what to do with `ok: false`); the watchdog also runs its own full-callback
 * timeout around the call.
 *
 * Guarantees:
 *   - `ReviewModelClient.complete()` NEVER throws; failures resolve to
 *     `{ ok: false, content: '', errorCode }` with stable machine codes
 *     (`missing-key`, plus the `src/moss/chat.ts` codes `bad-config`,
 *     `timeout`, `network`, `bad-json`, `empty-content`, `http-<status>`).
 *   - A result never carries the API key, the system/user prompts or an
 *     upstream error body.
 *   - The API key is read lazily via `getApiKey()` on every call, so a key
 *     rotated/added later is picked up without rebuilding the client.
 */
import { MOSS_LLM_DEFAULT_MAX_TOKENS, MOSS_LLM_MODEL, complete as completeMossChat } from './chat.js';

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

function elapsedSince(started: number): number {
  return Math.max(0, Math.round(Date.now() - started));
}

function normalizeApiKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveModel(model: unknown): string {
  return typeof model === 'string' && model.trim().length > 0 ? model.trim() : MOSS_LLM_MODEL;
}

/**
 * MOSS-backed review client. Wraps `complete()` from `src/moss/chat.ts` with
 * `json: true`, `reasoningEffort: 'low'`, `temperature: 0` and a default
 * `maxTokens` of 1024. Never throws.
 */
export function createMossReviewModel(options: MossReviewModelOptions): ReviewModelClient {
  const requestedModel = resolveModel(options.model);
  return {
    kind: 'moss',
    async complete(input: ReviewModelInput): Promise<ReviewModelResult> {
      const started = Date.now();
      const result = (overrides: Partial<ReviewModelResult> = {}): ReviewModelResult => ({
        ok: false,
        content: '',
        latencyMs: elapsedSince(started),
        model: requestedModel,
        errorCode: null,
        ...overrides,
      });
      try {
        let apiKey: string | undefined;
        try {
          apiKey = normalizeApiKey(await options.getApiKey());
        } catch {
          apiKey = undefined;
        }
        if (apiKey === undefined) return result({ errorCode: 'missing-key' });
        const completed = await completeMossChat({
          apiKey,
          baseUrl: options.baseUrl,
          model: options.model,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          maxTokens: input.maxTokens ?? MOSS_LLM_DEFAULT_MAX_TOKENS,
          reasoningEffort: 'low',
          temperature: 0,
          json: true,
          timeoutMs: input.timeoutMs ?? options.timeoutMs,
          fetchImpl: options.fetchImpl as typeof fetch | undefined,
        });
        return {
          ok: completed.ok,
          content: completed.ok ? completed.content : '',
          latencyMs: completed.latencyMs,
          model: completed.model,
          errorCode: completed.ok ? null : (completed.errorCode ?? 'network'),
        };
      } catch {
        // `complete()` already never throws; this guards the wrapper itself.
        return result({ errorCode: 'network' });
      }
    },
  };
}

/**
 * Tolerant parser for a review-model JSON reply:
 *   - strips a Markdown code fence (```json ... ``` or ``` ... ```),
 *   - tries each balanced `{ ... }` object in order, starting from every `{`
 *     candidate (so a malformed earlier brace does not hide a later valid
 *     object),
 *   - returns `undefined` when no balanced object parses.
 */
export function parseReviewJson(content: string): unknown | undefined {
  if (typeof content !== 'string') return undefined;
  let text = content;
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  if (fence !== null && fence[1] !== undefined) text = fence[1];
  let start = text.indexOf('{');
  while (start >= 0) {
    const end = findBalancedObjectEnd(text, start);
    if (end >= 0) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as unknown;
      } catch {
        /* malformed candidate: keep looking at later balanced objects */
      }
    }
    start = text.indexOf('{', start + 1);
  }
  return undefined;
}

/** Index of the `}` matching the `{` at `start` (strings/escapes aware), or -1. */
function findBalancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Build the review client for the configured model kind.
 * `'moss'` wraps the MOSS text model; `'dsh-auxiliary'` is delegated to
 * `deps.dshAuxiliary` (the DSH auxiliary-model adapter lives in
 * `src/moss/dsh-review-model.ts`, wired by `dshReviewModelClient()` in
 * `src/manager.ts`) and resolves to `undefined` when that provider is not
 * available.
 */
export function createReviewModel(
  kind: 'moss' | 'dsh-auxiliary',
  deps: {
    moss: MossReviewModelOptions;
    dshAuxiliary?: () => ReviewModelClient | undefined;
  },
): ReviewModelClient | undefined {
  if (kind === 'moss') return createMossReviewModel(deps.moss);
  if (kind === 'dsh-auxiliary') {
    try {
      return deps.dshAuxiliary?.() ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
