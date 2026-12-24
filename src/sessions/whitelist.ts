/**
 * Whitelist / visibility rules shared by the foreground session tools and the
 * task executor. All filtering is done here by the plugin: DSH's
 * `sessionController.list()` returns every session (including archived,
 * blank, subagent and side sessions) and carries no title/archived fields.
 */
import type {
  SessionSummary,
  SessionToolContext,
  Workspace,
} from './ports.js';

export const UNNAMED_TITLE = '(未命名)';

/** True when a thrown value is an abort/cancellation (or the signal has aborted). */
export function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (error === null || typeof error !== 'object') return false;
  const e = error as { name?: unknown; code?: unknown };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'ABORTED';
}

/** Throw the signal's abort reason when the call was cancelled. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  throw error;
}

export interface SessionInventory {
  readonly allowedIds: ReadonlySet<string>;
  readonly archived: ReadonlySet<string>;
  readonly workspaces: readonly Workspace[];
  /** Every row returned by sessionController.list(), keyed by sessionId. */
  readonly rows: ReadonlyMap<string, SessionSummary>;
  /** Original list order. */
  readonly order: readonly string[];
}

export interface VisibleSession {
  readonly sessionId: string;
  readonly title: string;
  /** Basename of the matched workspace path (or of row.cwd), never the full path. */
  readonly workspace: string;
  readonly workspaceId?: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly blank: boolean;
  readonly row: SessionSummary;
}

export interface VisibleSessionResult {
  readonly allowedIds: readonly string[];
  readonly sessions: readonly VisibleSession[];
}

export interface DerivedWorkspace {
  readonly id: string;
  readonly path: string;
  readonly base: string;
  readonly title?: string;
}

export interface TargetRejection {
  readonly ok: false;
  readonly code: 'not-allowed' | 'not-found' | 'archived' | 'origin' | 'blank';
  readonly reason: string;
}

export interface TargetEligible {
  readonly ok: true;
  readonly row: SessionSummary;
}

export type TargetEligibility = TargetEligible | TargetRejection;

/** Normalize a filesystem path for equality checks (handles Windows separators). */
export function normalizePathForCompare(value: string): string {
  let p = value.trim().replace(/\\/g, '/');
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return /^[a-zA-Z]:\//.test(p) ? p.toLowerCase() : p;
}

/** Last path segment of a workspace/cwd path; never the full path. */
export function pathBaseName(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  let p = value.trim().replace(/\\/g, '/');
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  if (p.length === 0) return '';
  const idx = p.lastIndexOf('/');
  const base = idx >= 0 ? p.slice(idx + 1) : p;
  if (base.length > 0) return base;
  // A root path such as "/" has no basename; keep the root marker.
  return p;
}

export async function loadSessionInventory(ctx: SessionToolContext): Promise<SessionInventory> {
  throwIfAborted(ctx.signal);
  const allowedRaw = await ctx.settings.getAllowedSessionIds();
  throwIfAborted(ctx.signal);
  const allowedIds = new Set<string>();
  for (const id of allowedRaw ?? []) {
    if (typeof id === 'string' && id.length > 0) allowedIds.add(id);
  }
  const listedWorkspaces = await ctx.workspaces.list();
  throwIfAborted(ctx.signal);
  const workspaces = Array.isArray(listedWorkspaces) ? listedWorkspaces : [];
  const response = await ctx.sessions.list({}, ctx.signal);
  throwIfAborted(ctx.signal);
  // Re-read the archive set after the awaits so the inventory is as fresh as
  // the last read; callers that perform side effects re-validate again.
  const archived = new Set<string>();
  for (const id of ctx.workspaces.archivedSessionIds ?? []) {
    if (typeof id === 'string') archived.add(id);
  }
  const rows = new Map<string, SessionSummary>();
  const order: string[] = [];
  for (const row of response?.items ?? []) {
    if (!row || typeof row.sessionId !== 'string') continue;
    if (!rows.has(row.sessionId)) order.push(row.sessionId);
    rows.set(row.sessionId, row);
  }
  return { allowedIds, archived, workspaces, rows, order };
}

/** Workspace that a session belongs to: by membership first, then by cwd equality. */
export function workspaceOfSession(
  workspaces: readonly Workspace[],
  sessionId: string,
  cwd: string | undefined,
): Workspace | undefined {
  const byMembership = workspaces.find((ws) => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId));
  if (byMembership) return byMembership;
  if (typeof cwd === 'string' && cwd.length > 0) {
    return workspaces.find((ws) => typeof ws.path === 'string' && normalizePathForCompare(ws.path) === normalizePathForCompare(cwd));
  }
  return undefined;
}

function titleFromProjection(row: SessionSummary): string | undefined {
  const hint = row.projections?.values?.title;
  if (typeof hint === 'string' && hint.trim().length > 0) return hint.trim();
  return undefined;
}

/**
 * The whitelist ∩ non-blank ∩ origin ∉ {subagent, side} ∩ non-archived set,
 * with titles resolved from projections first and sessionQuery snapshots as
 * fallback. `includeBlank` is only used by the executor's target validation
 * option (a freshly created session is blank until its first turn/start).
 */
export async function computeVisibleSessions(
  ctx: SessionToolContext,
  options: { readonly includeBlank?: boolean } = {},
): Promise<VisibleSessionResult> {
  const inventory = await loadSessionInventory(ctx);
  const titleFromRow = new Map<string, string>();
  const needTitles: string[] = [];
  for (const sessionId of inventory.order) {
    const row = inventory.rows.get(sessionId);
    if (!row) continue;
    if (!inventory.allowedIds.has(sessionId)) continue;
    if (inventory.archived.has(sessionId)) continue;
    if (row.origin === 'subagent' || row.origin === 'side') continue;
    if (row.blank === true && options.includeBlank !== true) continue;
    const projected = titleFromProjection(row);
    if (projected !== undefined) titleFromRow.set(sessionId, projected);
    else needTitles.push(sessionId);
  }
  const snapshotTitles = new Map<string, string>();
  if (needTitles.length > 0) {
    try {
      const results = await ctx.titles.readTitleSnapshots(needTitles, ctx.signal);
      for (const result of results ?? []) {
        if (!result || result.sessionId === undefined) continue;
        if (result.status !== 'fulfilled') continue;
        const title = result.value?.title?.title;
        if (typeof title === 'string' && title.trim().length > 0 && !snapshotTitles.has(result.sessionId)) {
          snapshotTitles.set(result.sessionId, title.trim());
        }
      }
    } catch (error) {
      // Title fallback is best effort for ordinary failures, but a cancelled
      // call must propagate (never swallow AbortError).
      if (isAbortLike(error, ctx.signal)) throw error;
      // keep "(未命名)" instead of failing the listing
    }
  }
  const sessions: VisibleSession[] = [];
  for (const sessionId of needTitles) titleFromRow.set(sessionId, snapshotTitles.get(sessionId) ?? UNNAMED_TITLE);
  for (const sessionId of inventory.order) {
    const row = inventory.rows.get(sessionId);
    if (!row) continue;
    if (!inventory.allowedIds.has(sessionId)) continue;
    if (inventory.archived.has(sessionId)) continue;
    if (row.origin === 'subagent' || row.origin === 'side') continue;
    if (row.blank === true && options.includeBlank !== true) continue;
    const title = titleFromRow.get(sessionId) ?? UNNAMED_TITLE;
    const ws = workspaceOfSession(inventory.workspaces, sessionId, row.cwd);
    const workspace = pathBaseName(ws?.path ?? row.cwd);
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
export function checkTargetEligible(
  inventory: SessionInventory,
  sessionId: string,
  options: { readonly allowBlank?: boolean } = {},
): TargetEligibility {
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
export function deriveWorkspaces(
  visible: readonly VisibleSession[],
  workspaces: readonly Workspace[],
): DerivedWorkspace[] {
  const out: DerivedWorkspace[] = [];
  const seen = new Set<string>();
  for (const session of visible) {
    const ws = workspaceOfSession(workspaces, session.sessionId, session.row.cwd);
    if (!ws || seen.has(ws.id)) continue;
    seen.add(ws.id);
    out.push({ id: ws.id, path: ws.path, base: pathBaseName(ws.path), ...(ws.title !== undefined ? { title: ws.title } : {}) });
  }
  return out;
}

/** Resolve the display title of one whitelisted session (projection then snapshot). */
export async function resolveSessionTitle(ctx: SessionToolContext, row: SessionSummary): Promise<string> {
  const projected = titleFromProjection(row);
  if (projected !== undefined) return projected;
  try {
    const results = await ctx.titles.readTitleSnapshots([row.sessionId], ctx.signal);
    for (const result of results ?? []) {
      if (result.status !== 'fulfilled' || result.sessionId !== row.sessionId) continue;
      const title = result.value?.title?.title;
      if (typeof title === 'string' && title.trim().length > 0) return title.trim();
    }
  } catch (error) {
    // A cancelled title lookup must propagate; other failures fall through to
    // the unnamed placeholder.
    if (isAbortLike(error, ctx.signal)) throw error;
  }
  return UNNAMED_TITLE;
}
