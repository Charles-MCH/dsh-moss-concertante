/**
 * Shared contracts for dsh-moss-concertante.
 * All modules import from here; no module-level mutable state anywhere.
 */
import { type DirectToolSettings } from './direct-tools/types.js';
export type SessionId = string;
export type TaskId = string;
export type DelegationId = string;
export type EventId = string;
/** Call lifecycle as shown in the overlay panel. */
export type CallState = 'idle' | 'connecting' | 'attached' | 'paused' | 'reconnecting' | 'offline' | 'error';
export type TaskStatus = 'queued' | 'running' | 'waiting_user' | 'waiting_credential' | 'completed' | 'failed' | 'cancelled' | 'ambiguous';
export interface TaskRecord {
    readonly taskId: TaskId;
    readonly delegationId: DelegationId;
    readonly targetSessionId: SessionId;
    readonly targetTitle: string;
    readonly objective: string;
    status: TaskStatus;
    readonly createdAt: number;
    updatedAt: number;
    /** Final result text or uncertainty reason; never another turn's text. */
    result?: string;
    uncertainty?: string;
    /**
     * Soft warning stored on a `completed` task whose turn also saw foreign
     * input. The raw final text stays in `result`; the final commentary content
     * delivered to MOSS is `attributionWarning + "\n\n" + result`.
     */
    attributionWarning?: string;
    /** Diagnostic labels of the foreign sources seen in the turn (never message bodies). */
    attributionSources?: string[];
    /** rpcId of the prompt we submitted into the target session. */
    rpcId?: string;
    /** turn number attributed to this task in the target session. */
    turn?: number;
    progress: ProgressEntry[];
}
export interface ProgressEntry {
    readonly at: number;
    readonly text: string;
    readonly source: 'backend-tool' | 'timeline' | 'host';
}
/** Outbox frame kinds map to MOSS append actions. */
export type OutboxKind = 'thinking' | 'commentary' | 'final';
export interface OutboxFrame {
    readonly id: string;
    readonly eventId: EventId;
    readonly delegationId: DelegationId;
    readonly kind: OutboxKind;
    readonly content: string;
    readonly status: 'in_progress' | 'completed' | 'failed';
    readonly createdAt: number;
    tries: number;
    ackedAt?: number;
}
export interface VoiceProfile {
    personaName: string;
    aliases: string[];
    personaPrompt: string;
    replyRules: string;
    scenarioPreset: 'normal' | 'eager' | 'cautious';
    scenarioDescription: string;
    replyLanguage: string;
    voiceId: string;
    /** `media.output.configure.speed`; null = follow the server default (field not sent). Range 0.5..1.5 (probe P15). */
    speechRate: number | null;
    /** `media.output.configure.volume_db`; null = follow the server default (field not sent). Range -20..16 dB (probe P15). */
    volumeDb: number | null;
    idleTimeoutS: number;
    wakePolicy: 'speech' | 'none';
    outputSampleRate: 16000 | 24000 | 48000;
    /** `media.output.configure.delivery_lead_ms`; null = follow the server default (field not sent). Range 300..10000 ms (probe P15). */
    deliveryLeadMs: number | null;
    memoryScope: 'user';
    stableUserId: string;
}
export interface PluginSettings {
    allowedSessionIds: SessionId[];
    profile: VoiceProfile;
    gateway: {
        port: number;
        tailscaleEnabled: boolean;
        tailscaleAddress: string;
        sourceAllowlist: string[];
    };
    summarizer: {
        provider: string;
        model: string;
    } | null;
    timelineReceipts: boolean;
    credentials: Record<string, {
        allowBackendModelRead: boolean;
    }>;
    /** MOSS direct tools: master switch, allowlist and execution limits (default off). */
    directTools: DirectToolSettings;
    /**
     * Permission mode applied to the ONE session created by
     * `concertante_voice_session_create`; default `'auto'` (Auto review with
     * workspace-write fallback). `'workspace-write'` never tries Auto and
     * `'default'` never touches the permission port.
     */
    sessionCreatePermission: SessionCreatePermissionMode;
    /**
     * Agent preset requested for the ONE session created by
     * `concertante_voice_session_create`: `'standard'` explicitly requests the
     * native/traditional preset (`agentPreset: 'standard'`, where tools such as
     * background progress reporting can be called directly); `'default'` passes
     * no preset so DSH's configured default session mode applies (which may be
     * PTC). Default `'standard'`.
     */
    sessionCreatePreset: SessionCreatePreset;
    /**
     * LLM review settings shared by the two review features (dispatch watchdog
     * review and pre-voice dedup/summary filtering). This only stores the
     * owner's choice; the features are wired in later.
     */
    llmReview: LlmReviewSettings;
}
/** Review model backend for `settings.llmReview.model`. */
export type LlmReviewModel = 'moss' | 'dsh-auxiliary';
/** Per-feature switch for `settings.llmReview.watchdog` / `.prevoice`. */
export type LlmReviewMode = 'off' | 'shadow' | 'on';
/** See {@link PluginSettings.llmReview}. */
export interface LlmReviewSettings {
    model: LlmReviewModel;
    watchdog: LlmReviewMode;
    prevoice: LlmReviewMode;
}
/** See {@link PluginSettings.sessionCreatePermission}. */
export type SessionCreatePermissionMode = 'auto' | 'workspace-write' | 'default';
/** See {@link PluginSettings.sessionCreatePreset}. */
export type SessionCreatePreset = 'standard' | 'default';
/** Client<->Host control plane over ctx.connection.rpc channel '/moss-concertante'. */
export type ControlEndpoint = 'state' | 'call.start' | 'call.stop' | 'call.mute' | 'call.interrupt' | 'sessions.list' | 'sessions.select' | 'tasks.list' | 'settings.get' | 'settings.set' | 'directTools.catalog' | 'credentials.list' | 'credentials.set' | 'credentials.delete' | 'credentials.toggleBackendRead' | 'credentials.dismissRequest' | 'audio.ticket' | 'gateway.candidates' | 'tokens.list' | 'tokens.create' | 'tokens.revoke' | 'pairing.qrcode' | 'interaction.pending' | 'interaction.answer' | 'voices.list' | 'voices.verify' | 'voices.preview';
export interface InteractionRequest {
    readonly requestId: string;
    readonly kind: 'question' | 'approval';
    readonly sessionId: SessionId;
    readonly toolName?: string;
    readonly payload: unknown;
    readonly createdAt: number;
}
export declare const DEFAULT_PROFILE: VoiceProfile;
export declare const DEFAULT_SETTINGS: PluginSettings;
/** MOSS protocol constants. */
export declare const MOSS_LIMITS: {
    readonly instructionsMaxChars: 16000;
    readonly toolsMax: 128;
    readonly appendMaxChars: 2000;
    readonly inputSampleRate: 16000;
    readonly inputFrameBytes: 640;
};
