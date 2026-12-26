/**
 * Shared contracts for MOSS direct tools (catalog, settings and the pure
 * helpers the dedicated-agent/executor will build on).
 *
 * This module is dependency-free at runtime except for its own frozen
 * constants, so both Host code and tests can import it without pulling in the
 * manager, the RPC plane or DSH itself.
 */

export type DirectToolSourceKind = 'dsh' | 'plugin' | 'mcp' | 'unknown';
export type DirectToolRiskHint = 'read' | 'write' | 'unknown';

/** One entry as reported by the Host tool lister (the injectable port below). */
export interface DirectToolListerEntry {
  /** Real DSH tool name. */
  name: string;
  description: string;
  /** Original JSON Schema, passed through untouched. */
  parameters: unknown;
  /** DSH `presentCall` kind when the tool implements presentation (if any). */
  presentCallKind?: string;
  sourceKind?: DirectToolSourceKind;
  /** `'dsh'` | plugin name | MCP server name. */
  sourceName?: string;
  /** Defaults to `true` when omitted. */
  available?: boolean;
  unavailableReason?: string;
}

/** Host-side port: the only thing the catalog needs from the tool subsystem. */
export interface DirectToolLister {
  list(): Promise<readonly DirectToolListerEntry[]>;
}

export interface DirectToolCatalogEntry {
  name: string;
  mossName: string;
  renamed: boolean;
  sourceKind: DirectToolSourceKind;
  sourceName: string;
  /** Truncated to at most 300 Unicode code points. */
  description: string;
  /** Hint only. Never a gate by itself. */
  riskHint: DirectToolRiskHint;
  riskReasons: string[];
  /** Hint only: likely to return long text or sensitive bodies; prefer delegation. */
  heavy: boolean;
  heavyReasons: string[];
  builtinExcluded: boolean;
  builtinExcludedReason?: string;
  available: boolean;
  unavailableReason?: string;
  enabled: boolean;
  /**
   * True when `name` is not in `settings.reviewed` (computed for every source
   * kind and for ghost rows too). UI review hint only: never changes
   * `enabled` / sendability; a manually enabled new tool may still be called.
   */
  newTool: boolean;
  /** sha256(raw description + '\u0000' + JSON.stringify(parameters)) first 16 hex chars (description is not truncated). */
  descHash: string;
}

export interface DirectToolCatalog {
  generatedAt: number;
  listerReady: boolean;
  listerError?: string;
  enabledCount: number;
  totalCount: number;
  entries: DirectToolCatalogEntry[];
}

export interface DirectToolSettings {
  /** Master switch; default false. */
  enabled: boolean;
  /** Enabled real tool names (allowlist). */
  tools: string[];
  /** Real names the user has already reviewed (UI `newTool` hint only; never a gate). */
  reviewed: string[];
  /** Default true. */
  hideDedicatedAgent: boolean;
  /** Default 2500, range 500..8000. */
  timeoutMs: number;
  /** Default 800, range 200..4000. */
  maxOutputCodePoints: number;
}

/**
 * The eight foreground MOSS control tools registered by this plugin. Direct
 * tools must never take one of these names (nor the MOSS reserved name
 * `run_code`); the alias pass appends a short hash instead.
 */
export const MOSS_CONTROL_TOOL_NAMES: readonly string[] = Object.freeze([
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
export const MOSS_RESERVED_TOOL_NAMES: readonly string[] = Object.freeze(['run_code']);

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
} as const);

export const DEFAULT_DIRECT_TOOL_SETTINGS: DirectToolSettings = Object.freeze({
  enabled: false,
  tools: Object.freeze([]) as unknown as string[],
  reviewed: Object.freeze([]) as unknown as string[],
  hideDedicatedAgent: true,
  timeoutMs: DIRECT_TOOL_SETTINGS_LIMITS.timeoutMs.default,
  maxOutputCodePoints: DIRECT_TOOL_SETTINGS_LIMITS.maxOutputCodePoints.default,
});
