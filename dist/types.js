/**
 * Shared contracts for dsh-moss-concertante.
 * All modules import from here; no module-level mutable state anywhere.
 */
import { DEFAULT_DIRECT_TOOL_SETTINGS, } from './direct-tools/types.js';
/** Recursively freeze a value so exported defaults can never be mutated by a consumer. */
function deepFreeze(value) {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const key of Object.keys(value)) {
            deepFreeze(value[key]);
        }
        Object.freeze(value);
    }
    return value;
}
export const DEFAULT_PROFILE = deepFreeze({
    personaName: '小莫',
    aliases: [],
    personaPrompt: '',
    replyRules: '',
    scenarioPreset: 'normal',
    scenarioDescription: '',
    replyLanguage: 'zh',
    voiceId: '',
    speechRate: null,
    volumeDb: null,
    idleTimeoutS: 30,
    wakePolicy: 'speech',
    outputSampleRate: 24000,
    deliveryLeadMs: null,
    memoryScope: 'user',
    stableUserId: '',
});
export const DEFAULT_SETTINGS = deepFreeze({
    allowedSessionIds: [],
    profile: DEFAULT_PROFILE,
    gateway: { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
    summarizer: null,
    timelineReceipts: true,
    credentials: {},
    directTools: DEFAULT_DIRECT_TOOL_SETTINGS,
    sessionCreatePermission: 'auto',
    sessionCreatePreset: 'standard',
    llmReview: { model: 'moss', watchdog: 'off', prevoice: 'off' },
});
/** MOSS protocol constants. */
export const MOSS_LIMITS = {
    instructionsMaxChars: 16000,
    toolsMax: 128,
    appendMaxChars: 2000, // progress and final, Unicode chars
    inputSampleRate: 16000,
    inputFrameBytes: 640, // 20ms mono s16le
};
//# sourceMappingURL=types.js.map