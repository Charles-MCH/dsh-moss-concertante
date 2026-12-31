import type { DirectToolCatalog, DirectToolCatalogEntry, DirectToolListerEntry, DirectToolSettings } from './types.js';
/** Fixed reason required by the contract for tools over the MOSS ceiling. */
export declare const DIRECT_TOOL_OVER_LIMIT_REASON = "\u8D85\u8FC7 MOSS \u5DE5\u5177\u4E0A\u9650 128";
/** Reason for a selected real tool name that the lister no longer reports. */
export declare const DIRECT_TOOL_MISSING_REASON = "\u5DE5\u5177\u5F53\u524D\u4E0D\u53EF\u89C1\uFF0C\u53EF\u80FD\u5DF2\u5378\u8F7D\u6216\u672A\u52A0\u8F7D";
/** Fallback reason when the lister reports a tool as unavailable without one. */
export declare const DIRECT_TOOL_UNAVAILABLE_REASON = "\u5DE5\u5177\u5F53\u524D\u4E0D\u53EF\u7528";
/** Default listerError when the RPC has no injected provider yet. */
export declare const DIRECT_TOOL_NO_PROVIDER_REASON = "\u5DE5\u5177\u6E05\u5355\u63D0\u4F9B\u8005\u5C1A\u672A\u63A5\u5165\uFF08directTools.catalog\uFF09";
/** Reason shown on every direct-tool row when no native session mode is available. */
export declare const DIRECT_TOOL_NO_NATIVE_PRESET_REASON = "\u76F4\u4F9B\u4E0D\u53EF\u7528\uFF1A\u5F53\u524D profile \u6CA1\u6709\u53EF\u7528\u7684\u539F\u751F\u4F1A\u8BDD\u6A21\u5F0F\uFF08standard\uFF09";
/**
 * Assign one deterministic, collision-free MOSS alias per real tool name.
 * Input is sorted by real name first, so the result never depends on lister
 * order. A legal, unreserved, collision-free name is kept as-is; otherwise
 * the sanitised base is used, and when that is over-long, reserved or
 * colliding we append `_` + the first 8 hex chars of sha256(real name).
 * Residual collisions deterministically extend the hash (never silently).
 */
export declare function assignMossToolNames(names: readonly string[]): ReadonlyMap<string, string>;
/** Optional overrides for one catalog build. */
export interface DirectToolCatalogBuildOptions {
    /**
     * When set to a non-empty string, EVERY row becomes `available:false` with
     * this reason (used when the dedicated Agent cannot mount a native preset).
     */
    readonly unavailableReason?: string;
}
/**
 * Build the catalog from raw lister entries.
 *
 * Defensive behaviour (documented deviations/choices):
 *  - malformed lister entries (non-object, empty/non-string name) are skipped;
 *  - duplicate real names keep the first lister occurrence;
 *  - selected real names absent from the lister become unavailable "ghost"
 *    rows (`available:false`, `enabled:true` while the master switch is on)
 *    so the settings UI always has a row the user can uncheck;
 *  - `descHash = sha256(raw description + '\u0000' + JSON.stringify(parameters)).slice(0,16)`
 *    over the full original lister description (never truncated), so a change
 *    past the 300-code-point display cap still changes the hash;
 *  - over-cap enabled rows are disabled with the fixed reason
 *    `超过 MOSS 工具上限 128`; `enabledCount + 6 <= 128` always holds.
 */
export declare function buildDirectToolCatalog(listerEntries: readonly DirectToolListerEntry[], settings: DirectToolSettings, now: number, options?: DirectToolCatalogBuildOptions): DirectToolCatalog;
/** Catalog value for "the lister could not run" (`listerReady:false`). */
export declare function notReadyDirectToolCatalog(reason?: string, now?: number): DirectToolCatalog;
/**
 * True only when an entry may actually be exposed/called right now:
 * enabled by the user, available, and not built-in-excluded. `enabled` alone
 * is not sufficient (a ghost row can be enabled while unavailable; an
 * excluded tool can appear in a hand-edited allowlist).
 */
export declare function isDirectToolSendable(entry: DirectToolCatalogEntry): boolean;
/** The exact entries an executor may expose to MOSS (never exceeds 120). */
export declare function selectEnabledDirectTools(catalog: DirectToolCatalog): DirectToolCatalogEntry[];
/** Look up by MOSS function name (the alias sent over the wire). */
export declare function findDirectToolByMossName(catalog: DirectToolCatalog, mossName: string): DirectToolCatalogEntry | undefined;
/** Look up by real DSH tool name. */
export declare function findDirectToolByName(catalog: DirectToolCatalog, name: string): DirectToolCatalogEntry | undefined;
