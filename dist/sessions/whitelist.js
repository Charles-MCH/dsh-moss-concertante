import { clampAppendContent, shortId } from '../util.js';
export const UNNAMED_TITLE = '(未命名)';
/** Last-resort workspace display name, only used when even the id is unusable. */
export const UNNAMED_WORKSPACE = '(未命名工作区)';
/** True when a thrown value is an abort/cancellation (or the signal has aborted). */
export function isAbortLike(error, signal) {
    if (signal?.aborted === true)
        return true;
    if (error === null || typeof error !== 'object')
        return false;
    const e = error;
    return e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'ABORTED';
}
/** Throw the signal's abort reason when the call was cancelled. */
export function throwIfAborted(signal) {
    if (!signal?.aborted)
        return;
    if (signal.reason !== undefined)
        throw signal.reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    throw error;
}
/** Normalize a filesystem path for equality checks (handles Windows separators). */
export function normalizePathForCompare(value) {
    let p = value.trim().replace(/\\/g, '/');
    while (p.length > 1 && p.endsWith('/'))
        p = p.slice(0, -1);
    return /^[a-zA-Z]:\//.test(p) ? p.toLowerCase() : p;
}
/** Last path segment of a workspace/cwd path; never the full path. */
export function pathBaseName(value) {
    if (typeof value !== 'string')
        return '';
    let p = value.trim().replace(/\\/g, '/');
    while (p.length > 1 && p.endsWith('/'))
        p = p.slice(0, -1);
    if (p.length === 0)
        return '';
    const idx = p.lastIndexOf('/');
    const base = idx >= 0 ? p.slice(idx + 1) : p;
    if (base.length > 0)
        return base;
    // A root path such as "/" has no basename; keep the root marker.
    return p;
}
/**
 * Resolve the directory a workspace record points at, across both DSH shapes:
 * - legacy 0.3.x / pre-tag local trees / test fixtures: the record itself
 *   carries `path`.
 * - DSH 0.4.0+ workspace storage v3 (since alpha.1, including rc.1): the
 *   record carries `defaultEnvironmentId`; the directory is read synchronously
 *   from `environments.mainDirectory(id)`.
 *
 * No official DSH 0.4.0-alpha.1+ record carries `path` (workspace storage v3);
 * the shape exists only in 0.3.x, pre-tag local trees and test fixtures, so
 * the `path` branch is unreachable on every supported runtime
 * (`engines.dsh ^0.4.0-alpha.1`).
 *
 * Purely best-effort: a missing service, a missing method, or a throwing read
 * (e.g. `EnvironmentUnknownError`) yields `undefined` and never propagates.
 */
export function resolveWorkspaceDirectory(ws, registry) {
    if (!ws)
        return undefined;
    if (typeof ws.path === 'string' && ws.path.trim().length > 0)
        return ws.path;
    const environmentId = ws.defaultEnvironmentId;
    if (typeof environmentId !== 'string' || environmentId.trim().length === 0)
        return undefined;
    try {
        const environments = registry?.environments;
        if (!environments || typeof environments.mainDirectory !== 'function')
            return undefined;
        const directory = environments.mainDirectory(environmentId);
        return typeof directory === 'string' && directory.trim().length > 0 ? directory : undefined;
    }
    catch {
        return undefined;
    }
}
/** Display budget for a workspace display-name candidate (Unicode code points). */
const WORKSPACE_NAME_MAX_CODE_POINTS = 80;
/**
 * Sanitize ONE workspace display-name candidate before it becomes a display
 * name: fold all whitespace (newlines / tabs included) to single spaces, drop
 * control characters, replace `（` `）` `、` with spaces (they collide with
 * listing and candidate-hint syntax), trim, then clamp to 80 code points with
 * `…` inside the budget. Applied uniformly to every candidate (directory
 * basename, title, cwd basename, id prefix): a directory name like
 * `项目（甲）、乙` or one containing newlines must not break or forge the
 * `${base}（workspaceId=${id}）` candidate syntax.
 */
function sanitizeWorkspaceDisplayName(value) {
    if (typeof value !== 'string')
        return '';
    const cleaned = value
        .replace(/\s+/g, ' ')
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
        .replace(/[（）、]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clampAppendContent(cleaned, WORKSPACE_NAME_MAX_CODE_POINTS);
}
/**
 * Pick a non-empty workspace display name from ordered candidates:
 * sanitized directory basename → sanitized title → sanitized cwd basename →
 * sanitized id prefix (all ≤80 code points). A candidate that sanitizes to the
 * empty string falls through to the next one, so the result is never empty.
 */
function pickWorkspaceName(parts) {
    const candidates = [
        pathBaseName(parts.directory),
        parts.title,
        pathBaseName(parts.cwd),
        typeof parts.id === 'string' ? shortId(parts.id.trim()) : '',
    ];
    for (const candidate of candidates) {
        const name = sanitizeWorkspaceDisplayName(candidate);
        if (name.length > 0)
            return name;
    }
    return UNNAMED_WORKSPACE;
}
/**
 * Non-empty display name for a session's (or derived) workspace:
 * sanitized resolved directory basename → sanitized `ws.title` → sanitized
 * `cwd` basename (unattributed sessions only; callers omit `cwd` for
 * attributed sessions and derived workspaces so one workspace never shows
 * different names) → sanitized id prefix (every candidate ≤80 code points).
 * Never empty: candidates that sanitize to '' fall through. `fallbackId` is
 * used when `ws` is absent, or when its own id is empty/whitespace.
 */
export function workspaceDisplayName(ws, registry, cwd, fallbackId) {
    const wsId = typeof ws?.id === 'string' && ws.id.trim().length > 0 ? ws.id : fallbackId;
    return pickWorkspaceName({
        directory: resolveWorkspaceDirectory(ws, registry),
        title: ws?.title,
        cwd,
        id: wsId,
    });
}
export async function loadSessionInventory(ctx) {
    throwIfAborted(ctx.signal);
    const allowedRaw = await ctx.settings.getAllowedSessionIds();
    throwIfAborted(ctx.signal);
    const allowedIds = new Set();
    for (const id of allowedRaw ?? []) {
        if (typeof id === 'string' && id.length > 0)
            allowedIds.add(id);
    }
    const listedWorkspaces = await ctx.workspaces.list();
    throwIfAborted(ctx.signal);
    const workspaces = Array.isArray(listedWorkspaces) ? listedWorkspaces : [];
    const response = await ctx.sessions.list({}, ctx.signal);
    throwIfAborted(ctx.signal);
    // Re-read the archive set after the awaits so the inventory is as fresh as
    // the last read; callers that perform side effects re-validate again.
    const archived = new Set();
    for (const id of ctx.workspaces.archivedSessionIds ?? []) {
        if (typeof id === 'string')
            archived.add(id);
    }
    const rows = new Map();
    const order = [];
    for (const row of response?.items ?? []) {
        if (!row || typeof row.sessionId !== 'string')
            continue;
        if (!rows.has(row.sessionId))
            order.push(row.sessionId);
        rows.set(row.sessionId, row);
    }
    return { allowedIds, archived, workspaces, rows, order };
}
/**
 * Workspace that a session belongs to. Membership in `sessionIds` is the sole
 * authority. The cwd equality fallback exists only for the legacy record shape
 * that carries a non-empty `path` (0.3.x, pre-tag local trees and test
 * fixtures). Supported DSH 0.4.0+ (workspace storage v3, since alpha.1,
 * including rc.1) records carry no directory and may share one, so on every
 * supported runtime this fallback never executes and cwd never decides
 * ownership.
 */
export function workspaceOfSession(workspaces, sessionId, cwd) {
    const byMembership = workspaces.find((ws) => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId));
    if (byMembership)
        return byMembership;
    if (typeof cwd === 'string' && cwd.length > 0) {
        return workspaces.find((ws) => typeof ws.path === 'string'
            && ws.path.trim().length > 0
            && normalizePathForCompare(ws.path) === normalizePathForCompare(cwd));
    }
    return undefined;
}
function titleFromProjection(row) {
    const hint = row.projections?.values?.title;
    if (typeof hint === 'string' && hint.trim().length > 0)
        return hint.trim();
    return undefined;
}
/**
 * The whitelist ∩ non-blank ∩ origin ∉ {subagent, side} ∩ non-archived set,
 * with titles resolved from projections first and sessionQuery snapshots as
 * fallback. `includeBlank` is only used by the executor's target validation
 * option (a freshly created session is blank until its first turn/start).
 */
export async function computeVisibleSessions(ctx, options = {}) {
    const inventory = await loadSessionInventory(ctx);
    const titleFromRow = new Map();
    const needTitles = [];
    for (const sessionId of inventory.order) {
        const row = inventory.rows.get(sessionId);
        if (!row)
            continue;
        if (!inventory.allowedIds.has(sessionId))
            continue;
        if (inventory.archived.has(sessionId))
            continue;
        if (row.origin === 'subagent' || row.origin === 'side')
            continue;
        if (row.blank === true && options.includeBlank !== true)
            continue;
        const projected = titleFromProjection(row);
        if (projected !== undefined)
            titleFromRow.set(sessionId, projected);
        else
            needTitles.push(sessionId);
    }
    const snapshotTitles = new Map();
    if (needTitles.length > 0) {
        try {
            const results = await ctx.titles.readTitleSnapshots(needTitles, ctx.signal);
            for (const result of results ?? []) {
                if (!result || result.sessionId === undefined)
                    continue;
                if (result.status !== 'fulfilled')
                    continue;
                const title = result.value?.title?.title;
                if (typeof title === 'string' && title.trim().length > 0 && !snapshotTitles.has(result.sessionId)) {
                    snapshotTitles.set(result.sessionId, title.trim());
                }
            }
        }
        catch (error) {
            // Title fallback is best effort for ordinary failures, but a cancelled
            // call must propagate (never swallow AbortError).
            if (isAbortLike(error, ctx.signal))
                throw error;
            // keep "(未命名)" instead of failing the listing
        }
    }
    const sessions = [];
    for (const sessionId of needTitles)
        titleFromRow.set(sessionId, snapshotTitles.get(sessionId) ?? UNNAMED_TITLE);
    for (const sessionId of inventory.order) {
        const row = inventory.rows.get(sessionId);
        if (!row)
            continue;
        if (!inventory.allowedIds.has(sessionId))
            continue;
        if (inventory.archived.has(sessionId))
            continue;
        if (row.origin === 'subagent' || row.origin === 'side')
            continue;
        if (row.blank === true && options.includeBlank !== true)
            continue;
        const title = titleFromRow.get(sessionId) ?? UNNAMED_TITLE;
        const ws = workspaceOfSession(inventory.workspaces, sessionId, row.cwd);
        // A session that resolved to a workspace shares that workspace's name:
        // only unattributed sessions may fall back to their own cwd.
        const workspace = workspaceDisplayName(ws, ctx.workspaces, ws === undefined ? row.cwd : undefined, sessionId);
        sessions.push({
            sessionId,
            title,
            workspace,
            ...(ws ? { workspaceId: ws.id } : {}),
            updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
            running: row.running === true,
            blank: row.blank === true,
            row,
        });
    }
    return { allowedIds: [...inventory.allowedIds], sessions };
}
/**
 * Whitelist-first eligibility used by select and the executor. Non-whitelisted
 * ids get the same generic rejection and never a title or other detail.
 * Archived/origin checks always apply; blank sessions are rejected unless the
 * caller allows them (the foreground `select` allows a freshly created blank
 * session, the executor's `allowBlankTargets` option decides execution).
 */
export function checkTargetEligible(inventory, sessionId, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { ok: false, code: 'not-allowed', reason: '会话不在可用白名单中' };
    }
    if (!inventory.allowedIds.has(sessionId)) {
        return { ok: false, code: 'not-allowed', reason: '会话不在可用白名单中' };
    }
    if (inventory.archived.has(sessionId)) {
        return { ok: false, code: 'archived', reason: '会话已归档，不能使用' };
    }
    const row = inventory.rows.get(sessionId);
    if (!row) {
        return { ok: false, code: 'not-found', reason: '会话不存在或当前不可用' };
    }
    if (row.origin === 'subagent' || row.origin === 'side') {
        return { ok: false, code: 'origin', reason: '该会话是子代理或侧会话，不能作为语音任务目标' };
    }
    if (row.blank === true && options.allowBlank !== true) {
        return { ok: false, code: 'blank', reason: '该会话是空白会话，尚不能执行任务' };
    }
    return { ok: true, row };
}
/**
 * Derived workspaces: only workspaces that own at least one currently visible
 * (whitelisted, non-blank, non-archived, main) session. Other workspaces are
 * never disclosed or creatable.
 */
export function deriveWorkspaces(visible, workspaces, registry) {
    const out = [];
    const seen = new Set();
    for (const session of visible) {
        const ws = workspaceOfSession(workspaces, session.sessionId, session.row.cwd);
        if (!ws || seen.has(ws.id))
            continue;
        seen.add(ws.id);
        const directory = resolveWorkspaceDirectory(ws, registry);
        out.push({
            id: ws.id,
            path: directory,
            base: pickWorkspaceName({ directory, title: ws.title, id: ws.id }),
            ...(ws.title !== undefined ? { title: ws.title } : {}),
        });
    }
    return out;
}
/** Resolve the display title of one whitelisted session (projection then snapshot). */
export async function resolveSessionTitle(ctx, row) {
    const projected = titleFromProjection(row);
    if (projected !== undefined)
        return projected;
    try {
        const results = await ctx.titles.readTitleSnapshots([row.sessionId], ctx.signal);
        for (const result of results ?? []) {
            if (result.status !== 'fulfilled' || result.sessionId !== row.sessionId)
                continue;
            const title = result.value?.title?.title;
            if (typeof title === 'string' && title.trim().length > 0)
                return title.trim();
        }
    }
    catch (error) {
        // A cancelled title lookup must propagate; other failures fall through to
        // the unnamed placeholder.
        if (isAbortLike(error, ctx.signal))
            throw error;
    }
    return UNNAMED_TITLE;
}
//# sourceMappingURL=whitelist.js.map