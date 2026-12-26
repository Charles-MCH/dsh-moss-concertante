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
import { ANNOUNCE_QUEUED_MESSAGE, ANNOUNCE_SENT_MESSAGE, MOSS_ANNOUNCE_TOOL_NAME } from './service.js';
import type { AnnounceService } from './service.js';

export { MOSS_ANNOUNCE_TOOL_NAME };

export const MOSS_ANNOUNCE_DESCRIPTION =
  '让 MOSS 语音前台向用户口播一条消息，用于定时提醒、任务结果转达等；只在 owner 白名单内的会话可用。'
  + '它不是给其他会话发消息，也不是任务派发。当前没有已接通的通话时消息会排队，等下次通话接通后补播。';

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
    render(args: unknown, value: unknown): { readonly type: 'text'; readonly text: string }[];
  };
  execute(args: unknown, exec: unknown): Promise<MossAnnounceToolValue>;
}

interface AnnounceToolExec {
  readonly agent?: { readonly id?: unknown };
  readonly signal?: AbortSignal;
}

/** The calling SessionId is `exec.agent.id` (DSH Agent.id IS the SessionId). */
export function announceCallerSessionId(exec: unknown): string {
  if (exec === null || typeof exec !== 'object') return '';
  const agent = (exec as AnnounceToolExec).agent;
  if (agent === null || typeof agent !== 'object') return '';
  return typeof agent.id === 'string' ? agent.id : '';
}

function execSignal(exec: unknown): AbortSignal | undefined {
  if (exec === null || typeof exec !== 'object') return undefined;
  const signal = (exec as AnnounceToolExec).signal;
  return signal !== null && typeof signal === 'object' ? signal : undefined;
}

/** Build the DSH tool definition over an AnnounceService (pure factory; registration is the caller's job). */
export function createMossAnnounceTool(service: AnnounceService): MossAnnounceToolDefinition {
  return {
    name: MOSS_ANNOUNCE_TOOL_NAME,
    description: MOSS_ANNOUNCE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: '要口播给用户的通知正文（1–500 个码点）。脱敏后超过 300 个码点会被截断，并标注“（已截断）”。',
        },
        urgent: {
          type: 'boolean',
          description: '可选：是否标记为紧急通知（仅作标记保存，不改变发送规则）。',
        },
        dedupeKey: {
          type: 'string',
          maxLength: 64,
          description: '可选：去重键（≤64 个字符）。去重按会话隔离：同一会话内相同 dedupeKey 在 10 分钟内只发送一次，重复调用会返回“已发送过相同通知”；不同会话使用相同 dedupeKey 互不影响。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['sent', 'queued'] },
          message: { type: 'string' },
        },
        required: ['status', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify(
          value !== null && typeof value === 'object'
            ? value
            : { status: 'queued', message: ANNOUNCE_QUEUED_MESSAGE },
        ),
      }],
    },
    execute: async (rawArgs, exec) => {
      const result = await service.announce(announceCallerSessionId(exec), rawArgs, execSignal(exec));
      return {
        status: result.status,
        message: result.status === 'sent' ? ANNOUNCE_SENT_MESSAGE : ANNOUNCE_QUEUED_MESSAGE,
      };
    },
  };
}
