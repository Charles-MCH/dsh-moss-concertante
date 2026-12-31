import type { DirectToolSettings } from './types.js';
/**
 * Normalise any value into a complete `DirectToolSettings`.
 * Never throws; missing / malformed input yields the safe defaults.
 */
export declare function normalizeDirectToolSettings(input: unknown): DirectToolSettings;
