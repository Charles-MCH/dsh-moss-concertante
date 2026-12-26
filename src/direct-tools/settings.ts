/**
 * Pure normaliser for `DirectToolSettings`.
 *
 * Used by `validateSettings()` (in store.ts) and by the catalog builder so a
 * persisted value, an RPC-merged candidate and a direct call all end up with
 * exactly the same shape. Lenient by design: unknown keys are dropped, bad
 * primitive types fall back to defaults, arrays are de-duplicated and bounded,
 * numbers are rounded and clamped into range. The master switch is only ever
 * `true` when the stored value is literally boolean `true` (default off).
 */
import {
  DEFAULT_DIRECT_TOOL_SETTINGS,
  DIRECT_TOOL_SETTINGS_LIMITS,
} from './types.js';
import type { DirectToolSettings } from './types.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Shared normaliser for a persisted real-tool-name list (`tools` / `reviewed`):
 * strings only, non-empty after trim, truncated to 256 code points, de-duplicated
 * in order (first occurrence wins), at most `maxItems`.
 */
function normalizeNameList(input: unknown, maxItems: number, maxChars: number): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(input)) return names;
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    if (raw.trim().length === 0) continue;
    const name = truncateCodePoints(raw, maxChars);
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= maxItems) break;
  }
  return names;
}

/**
 * Normalise any value into a complete `DirectToolSettings`.
 * Never throws; missing / malformed input yields the safe defaults.
 */
export function normalizeDirectToolSettings(input: unknown): DirectToolSettings {
  const record = isPlainRecord(input) ? input : {};
  const limits = DIRECT_TOOL_SETTINGS_LIMITS;

  const tools = normalizeNameList(record.tools, limits.maxTools, limits.maxToolNameChars);
  const reviewed = normalizeNameList(record.reviewed, limits.maxReviewed, limits.maxToolNameChars);

  return {
    enabled: record.enabled === true,
    tools,
    reviewed,
    hideDedicatedAgent:
      typeof record.hideDedicatedAgent === 'boolean'
        ? record.hideDedicatedAgent
        : DEFAULT_DIRECT_TOOL_SETTINGS.hideDedicatedAgent,
    timeoutMs: clampInteger(
      record.timeoutMs,
      limits.timeoutMs.min,
      limits.timeoutMs.max,
      limits.timeoutMs.default,
    ),
    maxOutputCodePoints: clampInteger(
      record.maxOutputCodePoints,
      limits.maxOutputCodePoints.min,
      limits.maxOutputCodePoints.max,
      limits.maxOutputCodePoints.default,
    ),
  };
}
