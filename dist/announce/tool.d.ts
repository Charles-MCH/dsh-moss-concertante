/**
 * DSH Host tool `moss_announce`.
 *
 * Shape follows the DSH 0.4 tool contract (`name`, `description`,
 * `parameters`, `output`, `execute`). `execute` returns the canonical
 * `{status, message}` value declared by `output.schema`; failures (whitelist
 * refusal, invalid args, scrub failure, rate limit, duplicate, persistence
 * failure) are raised as `AnnounceError`s, which the DSH tool pipeline turns
 * into an `isError: true` result whose model-facing text is the Chinese
 * message. The caller identity is `exec.agent.id` (the SessionId in DSH).
 *
 * The tool is registered globally by `index.apply` and unregistered with the
 * plugin fiber; authorization is enforced by AnnounceService on every call.
 */
import { MOSS_ANNOUNCE_TOOL_NAME } from './service.js';
import type { AnnounceService } from './service.js';
export { MOSS_ANNOUNCE_TOOL_NAME };
export declare const MOSS_ANNOUNCE_DESCRIPTION: string;
export interface MossAnnounceToolValue {
    readonly status: 'sent' | 'queued';
    readonly message: string;
}
/** Structural DSH ToolDefinition used by the Host tool registry. */
export interface MossAnnounceToolDefinition {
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
    execute(args: unknown, exec: unknown): Promise<MossAnnounceToolValue>;
}
/** The calling SessionId is `exec.agent.id` (DSH Agent.id IS the SessionId). */
export declare function announceCallerSessionId(exec: unknown): string;
/** Build the DSH tool definition over an AnnounceService (pure factory; registration is the caller's job). */
export declare function createMossAnnounceTool(service: AnnounceService): MossAnnounceToolDefinition;
