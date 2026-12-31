/**
 * Shared contracts for MOSS direct tools (catalog, settings and the pure
 * helpers the dedicated-agent/executor will build on).
 *
 * This module is dependency-free at runtime except for its own frozen
 * constants, so both Host code and tests can import it without pulling in the
 * manager, the RPC plane or DSH itself.
 */
/**
 * The eight foreground MOSS control tools registered by this plugin. Direct
 * tools must never take one of these names (nor the MOSS reserved name
 * `run_code`); the alias pass appends a short hash instead.
 */
export const MOSS_CONTROL_TOOL_NAMES = Object.freeze([
    'concertante_voice_sessions',
    'concertante_voice_session_select',
    'concertante_voice_session_create',
    'concertante_voice_tasks',
    'concertante_voice_pending_receipts',
    'concertante_voice_answer_question',
    'concertante_voice_task_cancel',
    'concertante_voice_task_update',
]);
/** Names reserved by the MOSS protocol itself. */
export const MOSS_RESERVED_TOOL_NAMES = Object.freeze(['run_code']);
export const DIRECT_TOOL_SETTINGS_LIMITS = Object.freeze({
    timeoutMs: Object.freeze({ min: 500, max: 8000, default: 2500 }),
    maxOutputCodePoints: Object.freeze({ min: 200, max: 4000, default: 800 }),
    /** Storage bound for the persisted allowlist (at most 120 can ever be active). */
    maxTools: 512,
    /** Storage bound for the persisted reviewed-name list. */
    maxReviewed: 2000,
    /** Cap for one stored real tool name (DSH names are much shorter). */
    maxToolNameChars: 256,
    /** Catalog entry description cap, in Unicode code points. */
    maxDescriptionCodePoints: 300,
    /** MOSS function-name length limit. */
    maxMossNameLength: 64,
});
export const DEFAULT_DIRECT_TOOL_SETTINGS = Object.freeze({
    enabled: false,
    tools: Object.freeze([]),
    reviewed: Object.freeze([]),
    hideDedicatedAgent: true,
    timeoutMs: DIRECT_TOOL_SETTINGS_LIMITS.timeoutMs.default,
    maxOutputCodePoints: DIRECT_TOOL_SETTINGS_LIMITS.maxOutputCodePoints.default,
});
//# sourceMappingURL=types.js.map