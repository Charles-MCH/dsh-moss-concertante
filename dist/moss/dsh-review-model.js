export const DSH_REVIEW_DEFAULT_MAX_TOKENS = 1536;
export const DSH_REVIEW_DEFAULT_TIMEOUT_MS = 6000;
export const DSH_REVIEW_FALLBACK_MODEL = 'dsh-auxiliary';
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Map a DSH machine failure code to a stable review error code. Only the
 * machine `code` is inspected — never `failure.message` or provider text.
 */
function mapFailureCode(code) {
    if (typeof code !== 'string')
        return 'provider-error';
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
    if (/^HTTP_5\d\d$/.test(value))
        return 'network';
    if (/^HTTP_\d+$/.test(value))
        return `http-${value.slice('HTTP_'.length)}`;
    return 'provider-error';
}
/** Read only the machine `code` of a thrown value (never its message/body). */
function thrownFailureCode(error) {
    try {
        if (isRecord(error) || error instanceof Error) {
            const code = error.code;
            if (typeof code === 'string')
                return code;
        }
    }
    catch {
        /* hostile getter: fall through to provider-error */
    }
    return undefined;
}
/** Fire-and-forget iterator cleanup that can never throw into `complete()`. */
function closeIterator(iterator) {
    try {
        const dispose = iterator.return;
        if (typeof dispose !== 'function')
            return;
        const pending = dispose.call(iterator);
        if (pending !== null && typeof pending === 'object' && typeof pending.catch === 'function') {
            void pending.catch(() => undefined);
        }
    }
    catch {
        /* cleanup failures are ignored */
    }
}
export function createDshAuxiliaryReviewModel(deps) {
    return {
        kind: 'dsh-auxiliary',
        async complete(input) {
            const started = Date.now();
            let model = DSH_REVIEW_FALLBACK_MODEL;
            const result = (overrides = {}) => ({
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
            let timer;
            const abortPromise = new Promise((resolve) => {
                controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
            });
            const race = (work) => Promise.race([work, abortPromise]);
            timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                // 1. Resolve the route through the optional DSH auxiliary-model slot.
                //    The primary route is a lazy reader's current selection (if any).
                let primary;
                try {
                    const selected = deps.getPrimary?.();
                    if (selected !== null && selected !== undefined
                        && typeof selected.provider === 'string' && selected.provider.trim() !== ''
                        && typeof selected.model === 'string' && selected.model.trim() !== '') {
                        primary = { provider: selected.provider.trim(), model: selected.model.trim() };
                    }
                }
                catch {
                    primary = undefined;
                }
                let racedSelection;
                try {
                    racedSelection = await race(Promise.resolve(deps.slot.resolve(primary, controller.signal)));
                }
                catch (error) {
                    if (controller.signal.aborted)
                        return result({ errorCode: 'timeout' });
                    return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
                }
                if (racedSelection === ABORTED || controller.signal.aborted)
                    return result({ errorCode: 'timeout' });
                const selection = racedSelection;
                if (!isRecord(selection) || !isRecord(selection.route))
                    return result({ errorCode: 'no-model' });
                const provider = typeof selection.route.provider === 'string' ? selection.route.provider.trim() : '';
                const routeModel = typeof selection.route.model === 'string' ? selection.route.model.trim() : '';
                if (provider === '' || routeModel === '')
                    return result({ errorCode: 'no-model' });
                model = routeModel;
                const configure = selection.configure;
                // 2. Cloud consent gate — strictly BEFORE prepareCall/stream. Any
                //    uncertainty (unknown provider, throwing helpers) fails closed.
                let local = false;
                try {
                    local = deps.isLocalProvider(provider) === true;
                }
                catch {
                    local = false;
                }
                if (!local) {
                    let consent = false;
                    try {
                        consent = deps.getConsent() === true;
                    }
                    catch {
                        consent = false;
                    }
                    if (consent !== true)
                        return result({ errorCode: 'cloud-consent-required' });
                }
                // 3. Prepare the call on the resolved route (streaming API only).
                let racedPrepared;
                try {
                    racedPrepared = await race(Promise.resolve(deps.llm.prepareCall({
                        provider,
                        model: routeModel,
                        temperature: 0,
                        maxTokens: input.maxTokens ?? DSH_REVIEW_DEFAULT_MAX_TOKENS,
                    }, controller.signal, configure)));
                }
                catch (error) {
                    if (controller.signal.aborted)
                        return result({ errorCode: 'timeout' });
                    return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
                }
                if (racedPrepared === ABORTED || controller.signal.aborted)
                    return result({ errorCode: 'timeout' });
                const prepared = racedPrepared;
                if (prepared === null || prepared === undefined
                    || typeof prepared.stream !== 'function') {
                    return result({ errorCode: 'provider-error' });
                }
                // 4. Dispatch the prepared call with the review system/user prompts.
                const streamOptions = {
                    ...(isRecord(prepared.config) ? prepared.config : {}),
                    system: input.system,
                    messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
                    signal: controller.signal,
                };
                let stream;
                try {
                    stream = prepared.stream(streamOptions);
                }
                catch (error) {
                    if (controller.signal.aborted)
                        return result({ errorCode: 'timeout' });
                    return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
                }
                if (stream === null || stream === undefined
                    || typeof stream[Symbol.asyncIterator] !== 'function') {
                    return result({ errorCode: 'provider-error' });
                }
                // 5. Consume the stream. Only `text-delta` text is accumulated;
                //    reasoning is ignored; tool calls / non-text blocks are rejected.
                const iterator = stream[Symbol.asyncIterator]();
                let text = '';
                let sawFinish = false;
                let finishCode = null;
                let badOutput = false;
                try {
                    for (;;) {
                        let step;
                        try {
                            const raced = await race(Promise.resolve(iterator.next()));
                            if (raced === ABORTED || controller.signal.aborted) {
                                return result({ errorCode: 'timeout' });
                            }
                            step = raced;
                        }
                        catch (error) {
                            if (controller.signal.aborted)
                                return result({ errorCode: 'timeout' });
                            return result({ errorCode: mapFailureCode(thrownFailureCode(error)) });
                        }
                        if (step.done === true)
                            break;
                        const chunk = step.value;
                        const type = isRecord(chunk) && typeof chunk.type === 'string' ? chunk.type : '';
                        if (type === 'text-delta') {
                            if (isRecord(chunk) && typeof chunk.text === 'string')
                                text += chunk.text;
                            continue;
                        }
                        if (type === 'reasoning-delta' || type === 'usage')
                            continue;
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
                            if (kind === 'stop')
                                finishCode = null;
                            else if (kind === 'max-tokens')
                                finishCode = 'truncated';
                            else if (kind === 'aborted')
                                finishCode = 'timeout';
                            else if (kind === 'error') {
                                const failure = reason !== undefined && isRecord(reason.failure) ? reason.failure : undefined;
                                finishCode = mapFailureCode(failure?.code);
                            }
                            else
                                finishCode = 'provider-error';
                            break;
                        }
                        // Unknown/malformed chunk: fail closed as a bad output.
                        badOutput = true;
                        break;
                    }
                }
                finally {
                    closeIterator(iterator);
                }
                if (badOutput)
                    return result({ errorCode: 'bad-output' });
                if (!sawFinish)
                    return result({ errorCode: 'no-finish' });
                if (finishCode !== null)
                    return result({ errorCode: finishCode });
                if (text.trim().length === 0)
                    return result({ errorCode: 'empty-content' });
                return result({ ok: true, content: text, errorCode: null });
            }
            catch {
                // The wrapper itself must never throw; a broken dependency degrades.
                return result({ errorCode: controller.signal.aborted ? 'timeout' : 'provider-error' });
            }
            finally {
                if (timer !== undefined)
                    clearTimeout(timer);
            }
        },
    };
}
//# sourceMappingURL=dsh-review-model.js.map