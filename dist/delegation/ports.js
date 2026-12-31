/**
 * Dependency-injection ports for the delegation state machine
 * (`DelegationStateManager`).
 *
 * The manager deliberately imports NOTHING from the concrete store,
 * connection or executor implementations: the lead wires those in. Every
 * method below accepts either a plain value or a Promise (the real JSON
 * store is async, simple fakes may be sync), and the manager always
 * `await`s / `Promise.resolve`s the result.
 *
 * Time is epoch milliseconds everywhere (`Date.now()` by default).
 */
// ---------------------------------------------------------------------------
// Abort reasons
// ---------------------------------------------------------------------------
export const TASK_CANCELLED_CODE = 'TASK_CANCELLED';
export const MANAGER_DISPOSED_CODE = 'MANAGER_DISPOSED';
export function createTaskCancelledError(reason) {
    const error = new Error(TASK_CANCELLED_CODE);
    error.name = 'LiveError';
    error.code = TASK_CANCELLED_CODE;
    if (typeof reason === 'string' && reason.length > 0)
        error.reason = reason;
    return error;
}
export function createDisposedError() {
    const error = new Error(MANAGER_DISPOSED_CODE);
    error.name = 'LiveError';
    error.code = MANAGER_DISPOSED_CODE;
    return error;
}
/** True for `TASK_CANCELLED` (code, name or message) thrown/rejected by an executor. */
export function isTaskCancelledError(error) {
    if (error === null || typeof error !== 'object')
        return false;
    const candidate = error;
    return (candidate.code === TASK_CANCELLED_CODE ||
        candidate.name === TASK_CANCELLED_CODE ||
        candidate.message === TASK_CANCELLED_CODE);
}
export function isManagerDisposedError(error) {
    if (error === null || typeof error !== 'object')
        return false;
    const candidate = error;
    return candidate.code === MANAGER_DISPOSED_CODE || candidate.message === MANAGER_DISPOSED_CODE;
}
//# sourceMappingURL=ports.js.map