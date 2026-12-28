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
import type { ReviewModelClient, ReviewModelInput, ReviewModelResult } from './review-model.js';

/** Structural surface of the DSH auxiliary slot handle (`AuxiliarySlot`). */
export interface DshAuxiliarySlotLike {
  resolve(
    primary?: unknown,
    signal?: AbortSignal,
  ): Promise<DshAuxiliarySelectionLike | undefined | null>;
}

export interface DshAuxiliarySelectionLike {
  route?: { provider?: unknown; model?: unknown } | null;
  configure?: unknown;
}

export interface DshPreparedCallLike {
  readonly config?: unknown;
  stream(options: unknown): AsyncIterable<unknown>;
}

/** Structural surface of `ctx.llm` used by the review call (streaming only). */
export interface DshLlmLike {
  prepareCall(
    config: unknown,
    signal?: AbortSignal,
    configure?: unknown,
  ): Promise<DshPreparedCallLike | undefined | null>;
}

export interface DshAuxiliaryReviewModelDeps {
  slot: DshAuxiliarySlotLike;
  llm: DshLlmLike;
  /** Cloud consent shared with the summarizer; only `true` allows non-local providers. */
  getConsent: () => boolean;
  /** Provider classification; unknown providers / throws are treated as non-local. */
  isLocalProvider: (providerId: string) => boolean;
  /** Current primary model, offered when the task follows the primary route. */
  getPrimary?: () => { provider: string; model: string } | undefined;
}

export const DSH_REVIEW_DEFAULT_MAX_TOKENS = 1536;
export const DSH_REVIEW_DEFAULT_TIMEOUT_MS = 6000;
export const DSH_REVIEW_FALLBACK_MODEL = 'dsh-auxiliary';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Map a DSH machine failure code to a stable review error code. Only the
 * machine `code` is inspected — never `failure.message` or provider text.
 */
function mapFailureCode(code: unknown): string {
  if (typeof code !== 'string') return 'provider-error';
  const value = code.trim();
  switch (value) {
    case 'AUXILIARY_MODEL_UNAVAILABLE':
      return 'no-model';
    case 'UNSUPPORTED_REASONING_EFFORT':
    case 'INVALID_CONFIG':
    case 'INVALID_PREPARED_CALL':
    case 'NO_ADAPTER':
    case 'UNKNOWN_MODEL':
      return 'bad-config';
    case 'ABORTED':
    case 'TIMEOUT':
      return 'timeout';
    case 'TRANSPORT':
    case 'STREAM_CLOSED':
    case 'SERVER':
    case 'HTTP_5xx':
      return 'network';
    case 'AUTH':
    case 'MISSING_CREDENTIAL':
    case 'INVALID_CREDENTIAL':
      return 'auth';
    case 'RATE_LIMIT':
      return 'rate-limit';
    case 'QUOTA':
    case 'ACCOUNT_QUOTA':
      return 'quota';
    case 'CONTEXT_WINDOW_EXCEEDED':
      return 'too-long';
    default:
      break;
  }
  if (/^HTTP_5\d\d$/.test(value)) return 'network';
  if (/^HTTP_\d+$/.test(value)) return `http-${value.slice('HTTP_'.length)}`;
  return 'provider-error';
}

/** Read only the machine `code` of a thrown value (never its message/body). */
function thrownFailureCode(error: unknown): unknown {
  try {
    if (isRecord(error) || error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
  } catch {
    /* hostile getter: fall through to provider-error */
  }
  return undefined;
}

/** Fire-and-forget iterator cleanup that can never throw into `complete()`. */
function closeIterator(iterator: { return?: (value?: unknown) => unknown }): void {
  try {
    const dispose = iterator.return;
    if (typeof dispose !== 'function') return;
    const pending = dispose.call(iterator);
    if (pending !== null && typeof pending === 'object' && typeof (pending as { catch?: unknown }).catch === 'function') {
      void (pending as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    /* cleanup failures are ignored */
  }
}

export function createDshAuxiliaryReviewModel(deps: DshAuxiliaryReviewModelDeps): ReviewModelClient {
  return {
    kind: 'dsh-auxiliary',
    async complete(input: ReviewModelInput): Promise<ReviewModelResult> {
      const started = Date.now();
      let model = DSH_REVIEW_FALLBACK_MODEL;
      const result = (overrides: Partial<ReviewModelResult> = {}): ReviewModelResult => ({
        ok: false,
        content: '',
        latencyMs: Math.max(0, Math.round(Date.now() - started)),
        model,
        errorCode: null,
        ...overrides,
      });

      const ABORTED = Symbol('dsh-review-timeout');
      const controller = new AbortController();
      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(0, input.timeoutMs)
        : DSH_REVIEW_DEFAULT_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abortPromise = new Promise<typeof ABORTED>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
      });
      const race = <T>(work: Promise<T>): Promise<T | typeof ABORTED> => Promise.race([work, abortPromise]);
      timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        // 1. Resolve the route through the optional DSH auxiliary-model slot.
        //    The primary route is a lazy reader's current selection (if any).
        let primary: { provider: string; model: string } | undefined;
        try {
          const selected = deps.getPrimary?.();
          if (
            selected !== null && selected !== undefined
            && typeof selected.provider === 'string' && selected.provider.trim() !== ''
            && typeof selected.model === 'string' && selected.model.trim() !== ''
          ) {
            primary = { provider: selected.provider.trim(), model: selected.model.trim() };
          }
        } catch {
          primary = undefined;
        }
        let racedSelection: DshAuxiliarySelectionLike | typeof ABORTED | undefined | null;
        try {
          racedSelection = await race(Promise.resolve(deps.slot.resolve(primary, controller.signal)));
        } catch (error) {
          if (controller.signal.aborted) return result({ errorCode: 'timeout' });
          return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
        }
        if (racedSelection === ABORTED || controller.signal.aborted) return result({ errorCode: 'timeout' });
        const selection = racedSelection;
        if (!isRecord(selection) || !isRecord(selection.route)) return result({ errorCode: 'no-model' });
        const provider = typeof selection.route.provider === 'string' ? selection.route.provider.trim() : '';
        const routeModel = typeof selection.route.model === 'string' ? selection.route.model.trim() : '';
        if (provider === '' || routeModel === '') return result({ errorCode: 'no-model' });
        model = routeModel;
        const configure = selection.configure;

        // 2. Cloud consent gate — strictly BEFORE prepareCall/stream. Any
        //    uncertainty (unknown provider, throwing helpers) fails closed.
        let local = false;
        try {
          local = deps.isLocalProvider(provider) === true;
        } catch {
          local = false;
        }
        if (!local) {
          let consent = false;
          try {
            consent = deps.getConsent() === true;
          } catch {
            consent = false;
          }
          if (consent !== true) return result({ errorCode: 'cloud-consent-required' });
        }

        // 3. Prepare the call on the resolved route (streaming API only).
        let racedPrepared: DshPreparedCallLike | typeof ABORTED | undefined | null;
        try {
          racedPrepared = await race(Promise.resolve(deps.llm.prepareCall(
            {
              provider,
              model: routeModel,
              temperature: 0,
              maxTokens: input.maxTokens ?? DSH_REVIEW_DEFAULT_MAX_TOKENS,
            },
            controller.signal,
            configure,
          )));
        } catch (error) {
          if (controller.signal.aborted) return result({ errorCode: 'timeout' });
          return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
        }
        if (racedPrepared === ABORTED || controller.signal.aborted) return result({ errorCode: 'timeout' });
        const prepared = racedPrepared;
        if (
          prepared === null || prepared === undefined
          || typeof (prepared as { stream?: unknown }).stream !== 'function'
        ) {
          return result({ errorCode: 'provider-error' });
        }

        // 4. Dispatch the prepared call with the review system/user prompts.
        const streamOptions = {
          ...(isRecord(prepared.config) ? prepared.config : {}),
          system: input.system,
          messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
          signal: controller.signal,
        };
        let stream: AsyncIterable<unknown>;
        try {
          stream = prepared.stream(streamOptions);
        } catch (error) {
          if (controller.signal.aborted) return result({ errorCode: 'timeout' });
          return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
        }
        if (
          stream === null || stream === undefined
          || typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function'
        ) {
          return result({ errorCode: 'provider-error' });
        }

        // 5. Consume the stream. Only `text-delta` text is accumulated;
        //    reasoning is ignored; tool calls / non-text blocks are rejected.
        const iterator = stream[Symbol.asyncIterator]();
        let text = '';
        let sawFinish = false;
        let finishCode: string | null = null;
        let badOutput = false;
        try {
          for (;;) {
            let step: IteratorResult<unknown>;
            try {
              const raced = await race(Promise.resolve(iterator.next()));
              if (raced === ABORTED || controller.signal.aborted) {
                return result({ errorCode: 'timeout' });
              }
              step = raced;
            } catch (error) {
              if (controller.signal.aborted) return result({ errorCode: 'timeout' });
              return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
            }
            if (step.done === true) break;
            const chunk = step.value;
            const type = isRecord(chunk) && typeof chunk.type === 'string' ? chunk.type : '';
            if (type === 'text-delta') {
              if (isRecord(chunk) && typeof chunk.text === 'string') text += chunk.text;
              continue;
            }
            if (type === 'reasoning-delta' || type === 'usage') continue;
            if (type === 'block-start') {
              const blockType = isRecord(chunk) && typeof chunk.blockType === 'string' ? chunk.blockType : '';
              if (blockType !== 'text' && blockType !== 'reasoning') {
                badOutput = true;
                break;
              }
              continue;
            }
            if (type === 'block-end') {
              const block = isRecord(chunk) && isRecord(chunk.block) ? chunk.block : undefined;
              const blockType = block !== undefined && typeof block.type === 'string' ? block.type : '';
              if (blockType !== 'text' && blockType !== 'reasoning') {
                badOutput = true;
                break;
              }
              continue;
            }
            if (type === 'tool-call-delta') {
              badOutput = true;
              break;
            }
            if (type === 'finish') {
              sawFinish = true;
              const reason = isRecord(chunk) && isRecord(chunk.reason) ? chunk.reason : undefined;
              const kind = reason !== undefined && typeof reason.kind === 'string' ? reason.kind : '';
              if (kind === 'stop') finishCode = null;
              else if (kind === 'max-tokens') finishCode = 'truncated';
              else if (kind === 'aborted') finishCode = 'timeout';
              else if (kind === 'error') {
                const failure = reason !== undefined && isRecord(reason.failure) ? reason.failure : undefined;
                finishCode = mapFailureCode(failure?.code);
              } else finishCode = 'provider-error';
              break;
            }
            // Unknown/malformed chunk: fail closed as a bad output.
            badOutput = true;
            break;
          }
        } finally {
          closeIterator(iterator);
        }

        if (badOutput) return result({ errorCode: 'bad-output' });
        if (!sawFinish) return result({ errorCode: 'no-finish' });
        if (finishCode !== null) return result({ errorCode: finishCode });
        if (text.trim().length === 0) return result({ errorCode: 'empty-content' });
        return result({ ok: true, content: text, errorCode: null });
      } catch {
        // The wrapper itself must never throw; a broken dependency degrades.
        return result({ errorCode: controller.signal.aborted ? 'timeout' : 'provider-error' });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
