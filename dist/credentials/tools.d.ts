/**
 * DSH backend Agent tools for user credentials (implementation notes §7, FR-11).
 *
 * Two tools are registered GLOBALLY on the Host `ctx.tools` (the backend DSH
 * model of any session/turn can call them); authorisation is enforced inside
 * every execution, never by visibility:
 *
 *   voice_get_credential({ref})
 *     The ONLY tool that returns a plaintext credential value, and only when
 *     the owner explicitly enabled `settings.credentials[ref].allowBackendModelRead
 *     === true` AND `ctx.credentials.resolve(ref)` yields a non-empty value.
 *     Every other case (disabled, unknown ref, not stored, invalid ref,
 *     resolve failure) is refused with ONE uniform text so the model cannot
 *     probe existence. `MOSS_LIVE_API_KEY` is never readable by a backend model.
 *
 *   voice_request_credential({ref, reason})
 *     Asks the Host to remind the owner (phone / settings page) to enter a
 *     credential. Always resolves to the fixed `{status:'waiting', message}`
 *     shape (the model polls `voice_get_credential` itself; Host calls never
 *     block). The reminder callback only ever receives the ref, a scrubbed &
 *     length-clamped reason and the caller identity — never a credential value.
 *
 * Audit: every call emits `logger.info` with the tool name, ref, outcome,
 * caller (agent/session/tool call ids) and timestamp. Values are NEVER logged,
 * placed in the reminder, or returned by any path other than the successful
 * `voice_get_credential` canonical `{value}` output.
 *
 * This module has no dependency on the manager (no import cycle): the manager
 * injects the credentials resolver, a live settings getter, the audit logger,
 * the scrubber and the reminder sink.
 */
import type { PluginSettings } from '../types.js';
import type { ToolExec } from '../executor/ports.js';
export declare const VOICE_GET_CREDENTIAL_TOOL_NAME = "concertante_backend_get_credential";
export declare const VOICE_REQUEST_CREDENTIAL_TOOL_NAME = "concertante_backend_request_credential";
/** The MOSS upstream API key ref. Must stay identical to manager.MOSS_KEY_REF. */
export declare const MOSS_KEY_CREDENTIAL_REF = "MOSS_LIVE_API_KEY";
/** Uniform refusal text for voice_get_credential (never reveals existence). */
export declare const CREDENTIAL_REFUSAL_TEXT = "\u8BE5\u51ED\u636E\u672A\u6388\u6743\u540E\u7AEF\u8BFB\u53D6\u6216\u4E0D\u5B58\u5728";
/** Fixed message of voice_request_credential. */
export declare const CREDENTIAL_WAITING_MESSAGE = "\u5DF2\u901A\u77E5\u7528\u6237\u5728\u624B\u673A/\u8BBE\u7F6E\u9875\u5F55\u5165\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5";
/** Refusal for refs that can never be requested/read by a backend model. */
export declare const CREDENTIAL_REQUEST_REFUSED_TEXT = "\u8BE5\u51ED\u636E\u4E0D\u652F\u6301\u7531\u540E\u7AEF\u6A21\u578B\u7533\u8BF7\u5F55\u5165";
/** Prefix of every credential audit log line. */
export declare const CREDENTIAL_AUDIT_MESSAGE = "dsh-moss-concertante credential audit";
export declare function isValidCredentialRef(ref: unknown): ref is string;
/** Who called a credential tool (audit only; never includes any value). */
export interface CredentialCaller {
    readonly agentId?: string;
    readonly sessionId?: string;
    readonly callId?: string;
    readonly rootCallId?: string;
}
/** Reminder payload handed to the manager by voice_request_credential. */
export interface CredentialRequestInput {
    readonly ref: string;
    /** Scrubbed + clamped; safe for audit logs and the owner-facing reminder. */
    readonly reason: string;
    readonly caller: CredentialCaller;
}
/** A pending "please enter credential <ref>" reminder shown on the phone/settings page. */
export interface CredentialRequestNotice {
    readonly requestId: string;
    readonly ref: string;
    readonly reason: string;
    readonly createdAt: number;
    lastRequestedAt: number;
    notifyCount: number;
    readonly caller: CredentialCaller;
}
/** Audit logger surface (a subset of the Host logger). */
export interface CredentialAuditLogger {
    info?(message: string, meta?: Record<string, unknown>): void;
    warn?(message: string, meta?: Record<string, unknown>): void;
    debug?(message: string, meta?: Record<string, unknown>): void;
}
/** Structural subset of the Host settings used by the tools. */
export interface CredentialSettingsView {
    readonly credentials?: Record<string, {
        readonly allowBackendModelRead?: boolean;
    } | undefined>;
}
/** Structural subset of `ctx.credentials`. */
export interface CredentialResolverPort {
    resolve?(ref: string): Promise<unknown> | unknown;
}
export interface CredentialToolsOptions {
    readonly credentials: CredentialResolverPort | undefined;
    /** Live settings getter (read on every execution so toggles apply immediately). */
    readonly getSettings: () => CredentialSettingsView | PluginSettings | undefined;
    readonly logger?: CredentialAuditLogger;
    /** Injectable clock (epoch ms) for deterministic audit timestamps/tests. */
    readonly now?: () => number;
    /** Host scrubber applied to the reason before it is stored/logged/pushed. */
    readonly scrub?: (text: string) => string;
    /** Reminder sink (manager: pending list + listeners + remote notifier). */
    readonly requestCredential?: (input: CredentialRequestInput) => unknown;
    /** Called after a successful plaintext read so the Host can clear its reminder. */
    readonly onCredentialRead?: (ref: string) => void;
}
/** DSH ToolDefinition-compatible shape (same family as ProgressToolDefinition). */
export interface CredentialToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: {
        readonly schema: Record<string, unknown>;
        render(args: unknown, value: unknown): {
            readonly type: 'text';
            readonly text: string;
        }[];
    };
    execute(args: unknown, exec: ToolExec): Promise<unknown>;
}
export interface CredentialToolSet {
    readonly getTool: CredentialToolDefinition;
    readonly requestTool: CredentialToolDefinition;
    /** Both tools in registration order. */
    readonly tools: readonly CredentialToolDefinition[];
}
/** Extract audit-only caller identity from a DSH ToolRunContext/ToolExec. */
export declare function credentialCallerOf(exec: unknown): CredentialCaller;
/**
 * Build the two backend credential tools. Registration is the caller's job
 * (`ctx.tools.register`); this factory is pure with respect to DSH.
 */
export declare function createCredentialTools(options: CredentialToolsOptions): CredentialToolSet;
