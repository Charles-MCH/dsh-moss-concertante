/**
 * Whitelist / visibility rules shared by the foreground session tools and the
 * task executor. All filtering is done here by the plugin: DSH's
 * `sessionController.list()` returns every session (including archived,
 * blank, subagent and side sessions) and carries no title/archived fields.
 */
import type { SessionSummary, SessionToolContext, Workspace, WorkspaceRegistryPort } from './ports.js';
export declare const UNNAMED_TITLE = "(\u672A\u547D\u540D)";
/** Last-resort workspace display name, only used when even the id is unusable. */
export declare const UNNAMED_WORKSPACE = "(\u672A\u547D\u540D\u5DE5\u4F5C\u533A)";
/** True when a thrown value is an abort/cancellation (or the signal has aborted). */
export declare function isAbortLike(error: unknown, signal?: AbortSignal): boolean;
/** Throw the signal's abort reason when the call was cancelled. */
export declare function throwIfAborted(signal?: AbortSignal): void;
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
    /**
     * Non-empty short name: sanitized resolved workspace directory base →
     * sanitized title → sanitized cwd base (unattributed sessions only) →
     * sanitized id prefix (every candidate ≤80 code points).
     */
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
    /** Resolved workspace directory; absent when neither shape yields one. */
    readonly path?: string;
    /** Non-empty display name: sanitized directory base → sanitized title → sanitized id prefix (≤80 code points). */
    readonly base: string;
    /** Original workspace title, kept verbatim (display names sanitize separately). */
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
export declare function normalizePathForCompare(value: string): string;
/** Last path segment of a workspace/cwd path; never the full path. */
export declare function pathBaseName(value: string | undefined): string;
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
export declare function resolveWorkspaceDirectory(ws: Workspace | undefined, registry?: Pick<WorkspaceRegistryPort, 'environments'> | undefined): string | undefined;
/**
 * Non-empty display name for a session's (or derived) workspace:
 * sanitized resolved directory basename → sanitized `ws.title` → sanitized
 * `cwd` basename (unattributed sessions only; callers omit `cwd` for
 * attributed sessions and derived workspaces so one workspace never shows
 * different names) → sanitized id prefix (every candidate ≤80 code points).
 * Never empty: candidates that sanitize to '' fall through. `fallbackId` is
 * used when `ws` is absent, or when its own id is empty/whitespace.
 */
export declare function workspaceDisplayName(ws: Workspace | undefined, registry?: Pick<WorkspaceRegistryPort, 'environments'> | undefined, cwd?: string, fallbackId?: string): string;
export declare function loadSessionInventory(ctx: SessionToolContext): Promise<SessionInventory>;
/**
 * Workspace that a session belongs to. Membership in `sessionIds` is the sole
 * authority. The cwd equality fallback exists only for the legacy record shape
 * that carries a non-empty `path` (0.3.x, pre-tag local trees and test
 * fixtures). Supported DSH 0.4.0+ (workspace storage v3, since alpha.1,
 * including rc.1) records carry no directory and may share one, so on every
 * supported runtime this fallback never executes and cwd never decides
 * ownership.
 */
export declare function workspaceOfSession(workspaces: readonly Workspace[], sessionId: string, cwd: string | undefined): Workspace | undefined;
/**
 * The whitelist ∩ non-blank ∩ origin ∉ {subagent, side} ∩ non-archived set,
 * with titles resolved from projections first and sessionQuery snapshots as
 * fallback. `includeBlank` is only used by the executor's target validation
 * option (a freshly created session is blank until its first turn/start).
 */
export declare function computeVisibleSessions(ctx: SessionToolContext, options?: {
    readonly includeBlank?: boolean;
}): Promise<VisibleSessionResult>;
/**
 * Whitelist-first eligibility used by select and the executor. Non-whitelisted
 * ids get the same generic rejection and never a title or other detail.
 * Archived/origin checks always apply; blank sessions are rejected unless the
 * caller allows them (the foreground `select` allows a freshly created blank
 * session, the executor's `allowBlankTargets` option decides execution).
 */
export declare function checkTargetEligible(inventory: SessionInventory, sessionId: string, options?: {
    readonly allowBlank?: boolean;
}): TargetEligibility;
/**
 * Derived workspaces: only workspaces that own at least one currently visible
 * (whitelisted, non-blank, non-archived, main) session. Other workspaces are
 * never disclosed or creatable.
 */
export declare function deriveWorkspaces(visible: readonly VisibleSession[], workspaces: readonly Workspace[], registry?: Pick<WorkspaceRegistryPort, 'environments'> | undefined): DerivedWorkspace[];
/** Resolve the display title of one whitelisted session (projection then snapshot). */
export declare function resolveSessionTitle(ctx: SessionToolContext, row: SessionSummary): Promise<string>;
