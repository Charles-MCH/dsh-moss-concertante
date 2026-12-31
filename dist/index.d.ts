import { GlobalVoiceManager } from './manager.js';
import type { VoiceActivityEvent } from './voice-activity.js';
export { GlobalVoiceManager, MOSS_KEY_REF, MOSS_DEFAULT_URL, MOSS_DEFAULT_MODEL, MOSS_VOICES_URL, buildInstructions } from './manager.js';
export type { CallSnapshot, GlobalVoiceManagerOptions, ManagerStateFile, StopCallResult, VoiceAudioChunk } from './manager.js';
export { ControlPlane, fetchMossVoices } from './rpc.js';
export { InteractionBridge } from './interaction.js';
export { Summarizer } from './summarizer.js';
export { TimelineReceipts } from './timeline.js';
export { RemoteGateway } from './gateway/index.js';
export { VoiceActivityTracker, deriveVoicePhase, VOICE_ACTIVITY_VERSION, VOICE_LISTENING_WATCHDOG_MS, VOICE_THINKING_IDLE_MS, VOICE_OFFLINE_MERGE_MS, VOICE_ACTIVITY_MAX_RUNS, } from './voice-activity.js';
export type { VoicePhase, VoicePending, VoiceActivityDelta, VoiceActivityEvent, VoiceActivityRun, VoiceActivityPlayback, VoiceActivitySample, VoiceActivityTrackerOptions, VoiceRunKind, VoiceRunIdSource, VoiceRunAudio, VoicePlaybackState, VoiceRunEndReason, VoiceBargeInSource, } from './voice-activity.js';
export { VoiceActivityStreamSet, VOICE_EVENTS_PATH, VOICE_EVENTS_HEARTBEAT_MS, VOICE_EVENTS_MAX_QUEUE, VOICE_EVENTS_HEARTBEAT_FRAME, VOICE_EVENTS_HEADERS, formatVoiceActivityFrame, } from './voice-activity-sse.js';
export type { VoiceActivitySource, VoiceActivitySseOptions } from './voice-activity-sse.js';
/**
 * Cordis service key of the read-only in-process voice activity facade. A
 * sibling Host plugin declares `inject: ['mossConcertanteVoice']` and reads
 * `ctx.mossConcertanteVoice`; it must not rely on the legacy non-enumerable
 * `ctx.mossConcertante` property.
 */
export declare const VOICE_SERVICE_KEY = "mossConcertanteVoice";
/** Read-only in-process fan-out facade provided as the `mossConcertanteVoice` Cordis service. */
export interface MossConcertanteVoiceService {
    onVoiceActivity(listener: (event: VoiceActivityEvent) => void): () => void;
    getSnapshot(): VoiceActivityEvent;
}
/** Cordis plugin name (matches package.json and cordis.patch.yml). */
export declare const name = "dsh-moss-concertante";
/**
 * Required Host services (DSH 0.3.0-rc.4 core/bundled). The manager still
 * reads optional collaborators defensively through `ctx.get`/optional chaining
 * so a missing optional capability degrades instead of crashing.
 */
export declare const inject: string[];
/**
 * Loose Standard-Schema-v1 config validator (what Cordis calls through
 * `Config['~standard'].validate`). Unknown keys are passed through untouched
 * so the settings page may persist its own options (e.g.
 * `summarizerCloudConsent`) through `configEditor`.
 */
export declare const Config: any;
/** Channel served for the overlay/settings Client (`ctx.connection.rpc.call('/moss-concertante', endpoint, payload)`). */
export declare const RPC_CHANNEL = "/moss-concertante";
/**
 * Cordis plugin entry. Creates the host-wide singleton manager, registers the
 * RPC control plane and ties disposal to the plugin fiber via `ctx.effect`.
 */
export declare function apply(ctx: any, config?: unknown): GlobalVoiceManager;
