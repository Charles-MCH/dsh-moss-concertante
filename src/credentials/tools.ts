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

export const VOICE_GET_CREDENTIAL_TOOL_NAME = 'concertante_backend_get_credential';
export const VOICE_REQUEST_CREDENTIAL_TOOL_NAME = 'concertante_backend_request_credential';

/** The MOSS upstream API key ref. Must stay identical to manager.MOSS_KEY_REF. */
export const MOSS_KEY_CREDENTIAL_REF = 'MOSS_LIVE_API_KEY';

/** Uniform refusal text for voice_get_credential (never reveals existence). */
export const CREDENTIAL_REFUSAL_TEXT = '该凭据未授权后端读取或不存在';
/** Fixed message of voice_request_credential. */
export const CREDENTIAL_WAITING_MESSAGE = '已通知用户在手机/设置页录入，请稍后重试';
/** Refusal for refs that can never be requested/read by a backend model. */
export const CREDENTIAL_REQUEST_REFUSED_TEXT = '该凭据不支持由后端模型申请录入';
/** Prefix of every credential audit log line. */
export const CREDENTIAL_AUDIT_MESSAGE = 'dsh-moss-concertante credential audit';

/** Same ref grammar as the credentials RPC (`^[A-Za-z_][A-Za-z0-9_]*$`, ≤128 chars). */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CREDENTIAL_REF_MAX_CHARS = 128;
const CREDENTIAL_REASON_MAX_CHARS = 500;

export function isValidCredentialRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= CREDENTIAL_REF_MAX_CHARS && CREDENTIAL_REF_PATTERN.test(ref);
}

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
  readonly credentials?: Record<string, { readonly allowBackendModelRead?: boolean } | undefined>;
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
    render(args: unknown, value: unknown): { readonly type: 'text'; readonly text: string }[];
  };
  execute(args: unknown, exec: ToolExec): Promise<unknown>;
}

export interface CredentialToolSet {
  readonly getTool: CredentialToolDefinition;
  readonly requestTool: CredentialToolDefinition;
  /** Both tools in registration order. */
  readonly tools: readonly CredentialToolDefinition[];
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Extract audit-only caller identity from a DSH ToolRunContext/ToolExec. */
export function credentialCallerOf(exec: unknown): CredentialCaller {
  if (!isRecord(exec)) return {};
  const caller: { agentId?: string; sessionId?: string; callId?: string; rootCallId?: string } = {};
  const rawAgent: unknown = exec.agent;
  if (rawAgent !== null && (typeof rawAgent === 'object' || typeof rawAgent === 'function')) {
    const agent = rawAgent as Record<string, any>;
    const session = isRecord(agent.session) ? agent.session : undefined;
    const agentId = nonEmptyString(agent.id);
    if (agentId !== undefined) caller.agentId = agentId;
    // DSH rc.4: Agent.id IS the session id; older fakes carry sessionId/session.id separately.
    const sessionId = nonEmptyString(agent.sessionId) ?? nonEmptyString(session?.sessionId) ?? nonEmptyString(session?.id) ?? nonEmptyString(agent.session_id);
    if (sessionId !== undefined) caller.sessionId = sessionId;
    else if (agentId !== undefined) caller.sessionId = agentId;
  }
  const callId = nonEmptyString(exec.callId);
  if (callId !== undefined) caller.callId = callId;
  const rootCallId = nonEmptyString(exec.rootCallId);
  if (rootCallId !== undefined) caller.rootCallId = rootCallId;
  return caller;
}

function readArgs(args: unknown, exec: ToolExec | undefined): Record<string, unknown> {
  if (isRecord(args)) return args;
  const fallback = isRecord(exec) ? exec.arguments : undefined;
  return isRecord(fallback) ? fallback : {};
}

function safeRefForAudit(rawRef: unknown, scrub: (text: string) => string): string {
  if (typeof rawRef !== 'string') return '<invalid>';
  const trimmed = rawRef.trim();
  if (trimmed.length === 0) return '<empty>';
  // A model could (wrongly) echo a secret into the ref field: scrub before logging.
  const safe = scrub(trimmed);
  return safe.length > CREDENTIAL_REF_MAX_CHARS ? `${safe.slice(0, CREDENTIAL_REF_MAX_CHARS)}…` : safe;
}

function clampText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Build the two backend credential tools. Registration is the caller's job
 * (`ctx.tools.register`); this factory is pure with respect to DSH.
 */
export function createCredentialTools(options: CredentialToolsOptions): CredentialToolSet {
  const logger = options.logger;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const scrub = (text: string): string => {
    if (typeof options.scrub !== 'function') return text;
    try {
      const cleaned = options.scrub(text);
      return typeof cleaned === 'string' ? cleaned : text;
    } catch {
      return text;
    }
  };

  const audit = (
    tool: string,
    rawRef: unknown,
    outcome: string,
    caller: CredentialCaller,
    extra: Record<string, unknown> = {},
  ): void => {
    try {
      const at = now();
      const ref = safeRefForAudit(rawRef, scrub);
      const callerFields: Record<string, unknown> = {};
      if (caller.agentId !== undefined) callerFields.agentId = caller.agentId;
      if (caller.sessionId !== undefined) callerFields.sessionId = caller.sessionId;
      if (caller.callId !== undefined) callerFields.callId = caller.callId;
      if (caller.rootCallId !== undefined) callerFields.rootCallId = caller.rootCallId;
      const meta: Record<string, unknown> = {
        audit: 'credential',
        tool,
        ref,
        outcome,
        caller: callerFields,
        at,
        ...extra,
      };
      const parts = [
        `tool=${tool}`,
        `ref=${ref}`,
        `outcome=${outcome}`,
        `agent=${caller.agentId ?? '-'}`,
        `session=${caller.sessionId ?? '-'}`,
        `call=${caller.callId ?? '-'}`,
        `at=${at}`,
      ];
      if (typeof extra.reason === 'string') parts.push(`reason=${extra.reason}`);
      const message = `${CREDENTIAL_AUDIT_MESSAGE} ${parts.join(' ')}`;
      if (typeof logger?.info === 'function') logger.info(message, meta);
      else if (typeof logger?.debug === 'function') logger.debug(message, meta);
    } catch {
      // Audit logging must never break a tool call.
    }
  };

  const resolveRefusal = (tool: string, rawRef: unknown, caller: CredentialCaller, detail: string): never => {
    audit(tool, rawRef, 'refused', caller, { detail });
    throw new Error(CREDENTIAL_REFUSAL_TEXT);
  };

  /* ---------------------------------------------------------------------- */
  /* voice_get_credential                                                   */
  /* ---------------------------------------------------------------------- */

  const getTool: CredentialToolDefinition = {
    name: VOICE_GET_CREDENTIAL_TOOL_NAME,
    description:
      '读取 owner 已保存的用户凭据明文（仅当 owner 在凭据设置中显式开启该 ref 的“后端模型可读”开关时才可用）。'
      + 'ref 是凭据引用名（例如 GITHUB_TOKEN）。未开启、未保存或未知的 ref 一律拒绝（不区分原因）。'
      + '拿到的明文只能用于用户授权、当前任务需要的填表/登录操作，绝不可写入进度播报、摘要、通话、MOSS 语音或回显给用户；'
      + '若返回被拒绝且用户尚未录入，可先调用 concertante_backend_request_credential 提醒用户，再稍后重试本工具。',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: '要读取的凭据引用名（字母/数字/下划线，如 GITHUB_TOKEN）；MOSS_LIVE_API_KEY 永远不可读。',
        },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          value: { type: 'string', description: '凭据明文；仅在 owner 显式授权后端读取时返回。' },
        },
        required: ['value'],
        additionalProperties: false,
      },
      // The model sees the canonical {value: "..."} JSON text.
      render: (_args, value) => {
        const record = isRecord(value) ? value : {};
        const plain = typeof record.value === 'string' ? record.value : '';
        return [{ type: 'text', text: JSON.stringify({ value: plain }) }];
      },
    },
    execute: async (rawArgs, exec) => {
      const caller = credentialCallerOf(exec);
      const args = readArgs(rawArgs, exec);
      const rawRef = args.ref;
      const ref = typeof rawRef === 'string' ? rawRef.trim() : '';

      // 1. The MOSS upstream key is NEVER readable by a backend model, whatever
      //    the settings say (setCredential/toggleBackendRead also reject it).
      if (ref === MOSS_KEY_CREDENTIAL_REF) return resolveRefusal(getTool.name, rawRef, caller, 'moss-key');
      // 2. Invalid / missing ref → same uniform refusal.
      if (!isValidCredentialRef(ref)) return resolveRefusal(getTool.name, rawRef, caller, 'invalid-ref');

      // 3. Per-ref opt-in switch read live from the Host settings (own property only).
      let settings: CredentialSettingsView | PluginSettings | undefined;
      try {
        settings = options.getSettings();
      } catch {
        settings = undefined;
      }
      const credentials = isRecord(settings) && isRecord(settings.credentials) ? settings.credentials : undefined;
      const entry = credentials !== undefined && Object.prototype.hasOwnProperty.call(credentials, ref) ? credentials[ref] : undefined;
      if (!isRecord(entry) || entry.allowBackendModelRead !== true) {
        return resolveRefusal(getTool.name, ref, caller, 'not-authorized');
      }

      // 4. Resolve the value from ctx.credentials. Missing service/value → same refusal.
      const resolver = options.credentials;
      if (!resolver || typeof resolver.resolve !== 'function') {
        return resolveRefusal(getTool.name, ref, caller, 'credentials-unavailable');
      }
      let resolved: unknown;
      try {
        resolved = await resolver.resolve(ref);
      } catch {
        // Never surface the resolver error text: it is not model-facing and could echo data.
        return resolveRefusal(getTool.name, ref, caller, 'resolve-failed');
      }
      const value = typeof resolved === 'string'
        ? resolved
        : isRecord(resolved) && typeof resolved.value === 'string'
          ? resolved.value
          : undefined;
      if (typeof value !== 'string' || value.length === 0) {
        return resolveRefusal(getTool.name, ref, caller, 'not-configured');
      }

      // 5. Authorised plaintext read. Audit WITHOUT the value; canonical output only.
      audit(getTool.name, ref, 'allowed', caller);
      try {
        options.onCredentialRead?.(ref);
      } catch {
        // reminder cleanup is best effort
      }
      return { value };
    },
  };

  /* ---------------------------------------------------------------------- */
  /* voice_request_credential                                               */
  /* ---------------------------------------------------------------------- */

  const requestTool: CredentialToolDefinition = {
    name: VOICE_REQUEST_CREDENTIAL_TOOL_NAME,
    description:
      '当完成当前任务需要用户尚未录入的凭据时调用：请 Host 通知 owner 在手机或设置页录入该凭据（ref 为凭据引用名，reason 简要说明用途）。'
      + '本工具立即返回固定等待状态，不会返回任何凭据值；之后请自行稍后重试 concertante_backend_get_credential({ref})（仅当 owner 已录入并开启“后端模型可读”时才会返回明文）。'
      + '不要编造、猜测或向用户索要明文。',
    parameters: {
      type: 'object',
      properties: {
        ref: {
          type: 'string',
          description: '需要用户录入的凭据引用名（字母/数字/下划线，如 GITHUB_TOKEN）；MOSS_LIVE_API_KEY 不可申请。',
        },
        reason: {
          type: 'string',
          description: '向 owner 说明为什么需要该凭据（简短、不要包含任何密码/密钥明文）。',
        },
      },
      required: ['ref', 'reason'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['waiting'] },
          message: { type: 'string' },
        },
        required: ['status', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE }) }],
    },
    execute: async (rawArgs, exec) => {
      const caller = credentialCallerOf(exec);
      const args = readArgs(rawArgs, exec);
      const rawRef = args.ref;
      const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
      const rawReason = typeof args.reason === 'string' ? args.reason.trim() : '';

      // MOSS key / invalid refs can never be requested by a backend model.
      if (!isValidCredentialRef(ref) || ref === MOSS_KEY_CREDENTIAL_REF) {
        audit(requestTool.name, rawRef, 'refused', caller, { detail: ref === MOSS_KEY_CREDENTIAL_REF ? 'moss-key' : 'invalid-ref' });
        throw new Error(CREDENTIAL_REQUEST_REFUSED_TEXT);
      }
      if (rawReason.length === 0) {
        audit(requestTool.name, ref, 'refused', caller, { detail: 'reason-required' });
        throw new Error('concertante_backend_request_credential.reason 必须是非空字符串（简要说明需要该凭据的用途）');
      }
      // Scrub + clamp BEFORE audit/reminder so a secret echoed into `reason` never lands in logs or UI.
      let reason = clampText(scrub(rawReason.trim()), CREDENTIAL_REASON_MAX_CHARS);
      if (reason.trim().length === 0) reason = '需要用户录入凭据';

      audit(requestTool.name, ref, 'requested', caller, { reason });
      try {
        await options.requestCredential?.({ ref, reason, caller });
      } catch (error) {
        try {
          logger?.warn?.(`${CREDENTIAL_AUDIT_MESSAGE} tool=${requestTool.name} ref=${safeRefForAudit(ref, scrub)} reminder-sink-failed`, {
            audit: 'credential',
            tool: requestTool.name,
            ref: safeRefForAudit(ref, scrub),
            outcome: 'reminder-sink-failed',
            at: now(),
          });
        } catch {
          /* ignore */
        }
        void error;
        // Fixed return regardless: the model polls voice_get_credential itself.
      }
      return { status: 'waiting', message: CREDENTIAL_WAITING_MESSAGE };
    },
  };

  return { getTool, requestTool, tools: [getTool, requestTool] };
}
