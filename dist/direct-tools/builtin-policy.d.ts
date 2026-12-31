/**
 * Static built-in tool policy for MOSS direct tools.
 *
 * The table below targets the shipped tool surface of DSH `0.4.0-alpha.1`
 * (the `@deepseek-ai/dsh-tool-*` / `@deepseek-ai/dsh-*-tool-*` packages that
 * register on `ctx.tools`, as harvested by DSH's `gen-tool-catalog` test:
 * fs read/search, shell/terminal, fs write, subagent control, plugin manager,
 * computer-use, schedule, worktree, goal, MCP resources, session search,
 * todo, team task, document, web and IM tools, plus the config-driven
 * `subagent_fork` / `subagent_claude_code` aliases and `cua`).
 *
 * One layer:
 *  - BUILTIN_EXCLUSION_RULES — category rules keyed by exact name or name
 *    prefix. A hit is always excluded (`builtinExcluded: true`) with the
 *    category as the reason, regardless of the source kind. Excluded tools
 *    stay visible in the catalog as a review hint, but can never be enabled.
 *
 * Every source kind (known DSH built-ins, plugins, MCP, and names of unknown
 * origin) is filtered by the same static exclusion table plus user selection
 * in settings. Unknown-origin tools are grouped by their name prefix for
 * display only and never gated behind an automatic review branch; the user
 * decides which of them to select.
 *
 * KNOWN_DSH_BUILTIN_TOOLS is the static inventory of DSH 0.4.0-alpha.1
 * built-ins, used only for source labelling (`sourceKind: 'dsh'`).
 */
import type { DirectToolSourceKind } from './types.js';
export interface BuiltinExclusionRule {
    /** Human-readable category shown in `builtinExcludedReason`. */
    readonly category: string;
    /** Exact tool names excluded by this category. */
    readonly exact?: readonly string[];
    /** Tool-name prefixes excluded by this category. */
    readonly prefixes?: readonly string[];
}
/**
 * Order matters only for the reason shown when several rules match; the
 * first matching rule wins. Prefix entries must include their trailing `_`
 * (or other separator) so `read` never matches `read_image` by accident.
 */
export declare const BUILTIN_EXCLUSION_RULES: readonly BuiltinExclusionRule[];
/**
 * Known DSH 0.4.0-alpha.1 built-in tool names, used only to label a tool's
 * source kind as `'dsh'` for grouping/display. Includes the shipped aliases
 * from the subagent tool config, `cua` (computer-use) and `ghost`. Tools that
 * already hit a category rule above are listed here as well.
 */
export declare const KNOWN_DSH_BUILTIN_TOOLS: readonly string[];
export interface BuiltinExclusionDecision {
    builtinExcluded: boolean;
    builtinExcludedReason?: string;
}
/** Whether `name` is a known DSH 0.4.0-alpha.1 built-in tool. */
export declare function isKnownDshBuiltin(name: string): boolean;
/** The category reason when a name hits the static exclusion table, else undefined. */
export declare function builtinExclusionCategory(name: string): string | undefined;
/**
 * Evaluate the built-in exclusion policy for one tool. The static category
 * rules apply to every source kind; there is no automatic review gate for
 * names outside KNOWN_DSH_BUILTIN_TOOLS (unknown-origin tools are grouped by
 * name prefix and the user selects them).
 */
export declare function evaluateBuiltinPolicy(name: string, _sourceKind: DirectToolSourceKind): BuiltinExclusionDecision;
