/**
 * Foreground MOSS function tools for controlling already-dispatched tasks:
 *  - `dsh_task_cancel`: locally cancel a running or queued task immediately
 *    (active runs are aborted, queued tasks are removed from the delegation
 *    queue) without waiting for other tasks to finish.
 *  - `dsh_task_update`: deliver a user supplement into the task's still-open
 *    turn at its next step boundary; queued tasks get it appended to their
 *    objective so it takes effect when they start.
 *
 * Like every foreground tool, `execute` always resolves to the
 * function_call_output string and reports failures as clear Chinese text
 * instead of throwing.
 *
 * NOTE: this module deliberately does NOT import from `./tools.ts` (which
 * imports this module to register the two tools in `FOREGROUND_TOOLS`): an
 * import back would create an ESM cycle that can evaluate `FOREGROUND_TOOLS`
 * before the tool consts are initialized. The two tiny helpers below mirror
 * the existing ones verbatim.
 */
import type { TaskRecord, TaskStatus } from '../types.js';
import type {
  MossFunctionTool,
  SessionToolContext,
  TaskControlCancelOutcome,
  TaskControlPort,
} from './ports.js';
import { isAbortLike } from './whitelist.js';

/** Verbatim copy of `OPERATION_ABORTED_MESSAGE` in `./tools.ts` (cycle-free). */
export const TASK_CONTROL_OPERATION_ABORTED_MESSAGE = '操作已取消：请求已中止，未执行任何写入或变更。';

/** Verbatim copy of `describeError` in `./tools.ts` (cycle-free). */
export function describeTaskControlError(error: unknown): string {
  if (error === null || error === undefined) return '未知错误';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const e = error as { message?: unknown; code?: unknown; name?: unknown };
    const message = typeof e.message === 'string' && e.message.trim().length > 0 ? e.message.trim() : '';
    const code = typeof e.code === 'string' && e.code.length > 0 ? e.code : '';
    if (message && code && !message.includes(code)) return `${message}（${code}）`;
    if (message) return message;
    if (code) return code;
    if (typeof e.name === 'string' && e.name.length > 0) return e.name;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function asObject(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

/* -------------------------------------------------------------------------- */
/* Fixed user-facing texts (verbatim contract)                                */
/* -------------------------------------------------------------------------- */

export function taskNotFoundText(taskId: string): string {
  return `未找到任务 ${taskId}。可调用 concertante_voice_tasks（不带参数）查看最近任务的精简列表。`;
}

function cancelTerminalText(taskId: string, status: TaskStatus): string | undefined {
  switch (status) {
    case 'completed':
      return `任务 ${taskId} 已经完成，无需取消。`;
    case 'failed':
      return `任务 ${taskId} 已经失败，无需取消。`;
    case 'cancelled':
      return `任务 ${taskId} 已经取消。`;
    case 'ambiguous':
      return `任务 ${taskId} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。`;
    default:
      return undefined;
  }
}

function cancelStoppingText(taskId: string): string {
  return `已对任务 ${taskId} 发出取消指令，正在停止，尚未确认；最终结果会通过回执告知，不要说已取消。`;
}

function updateEndedText(taskId: string): string {
  return `任务 ${taskId} 已结束，无法补充说明；请改派新任务。`;
}

function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'ambiguous';
}

/** Budget for confirming a local cancellation after issuing it (contract: ≤3000 ms). */
export const TASK_CANCEL_CONFIRM_TIMEOUT_MS = 3000;

/** Tool description for `dsh_task_cancel` (fixed contract wording). */
export const TASK_CANCEL_DESCRIPTION =
  '取消一个已派发的后台任务（正在执行或排队中）。正在执行的任务会立即被中止，排队中的任务会直接撤出队列，不需要等其它任务结束。taskId 必须是 concertante_voice_tasks 返回的真实任务 id；不确定时先调用 concertante_voice_tasks 查看。已完成、已失败或已取消的任务无需取消；结果不确定的任务无法确认是否已停止，请让用户到目标会话里确认。只有本工具返回"已取消"或收到该任务的最终回执时，才可以说任务已取消；返回"正在停止"时只说正在停止。';

/** Tool description for `dsh_task_update` (fixed contract wording). */
export const TASK_UPDATE_DESCRIPTION =
  '给一个已派发的后台任务补充说明。正在执行的任务：说明会送进它正在进行的那一轮，后端在当前步骤结束后就能看到，不需要等任务结束。还在排队（尚未开始）的任务：说明会并入任务目标，等它开始执行时一并生效。已结束的任务不接受补充，请改派新任务。message 用一两句话写清用户补充的要求或更正，不要写客套话。';

/* -------------------------------------------------------------------------- */
/* Task lookup (live whitelist re-read at execution time)                     */
/* -------------------------------------------------------------------------- */

async function readTask(ctx: SessionToolContext, taskId: string): Promise<TaskRecord | undefined> {
  const tasks = ctx.tasks;
  if (!tasks) return undefined;
  const raw = await tasks.get(taskId);
  const found: TaskRecord | undefined = Array.isArray(raw)
    ? (raw as readonly TaskRecord[]).find((task) => task?.taskId === taskId)
    : (raw as TaskRecord | undefined);
  return found ?? undefined;
}

/** Current whitelist set re-read at execution time; a failing read fails closed (empty). */
async function currentAllowedIdSet(ctx: SessionToolContext): Promise<Set<string>> {
  try {
    const raw = await ctx.settings.getAllowedSessionIds();
    const set = new Set<string>();
    for (const id of raw ?? []) {
      if (typeof id === 'string' && id.length > 0) set.add(id);
    }
    return set;
  } catch (error) {
    if (isAbortLike(error, ctx.signal)) throw error;
    return new Set<string>();
  }
}

/**
 * Look up `taskId` and re-check its target session against the live whitelist
 * exactly like `dsh_tasks`: a task whose target left the whitelist is reported
 * as not found (never disclosed or acted upon). Throws only on abort-like
 * read errors or unexpected `tasks.get` failures (callers map those).
 */
async function findAuthorizedTask(ctx: SessionToolContext, taskId: string): Promise<TaskRecord | undefined> {
  const task = await readTask(ctx, taskId);
  if (!task) return undefined;
  const allowed = await currentAllowedIdSet(ctx);
  if (ctx.signal?.aborted) return undefined;
  if (!allowed.has(task.targetSessionId)) return undefined;
  return task;
}

/* -------------------------------------------------------------------------- */
/* dsh_task_cancel                                                            */
/* -------------------------------------------------------------------------- */

export const dsh_task_cancel: MossFunctionTool = {
  name: 'concertante_voice_task_cancel',
  description: TASK_CANCEL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: '要取消的任务 id（必须是 concertante_voice_tasks 返回的真实 taskId）。',
      },
      reason: {
        type: 'string',
        description: '可选：取消原因，最多 200 个码点。',
      },
    },
    required: ['taskId'],
    additionalProperties: false,
  },
  async execute(rawArgs, ctx) {
    const args = asObject(rawArgs);
    const rawTaskId = args.taskId;
    if (typeof rawTaskId !== 'string' || rawTaskId.trim().length === 0) {
      return '参数错误：taskId 必须是非空字符串。';
    }
    const taskId = rawTaskId.trim();
    let reason: string | undefined;
    if (args.reason !== undefined && args.reason !== null) {
      if (typeof args.reason !== 'string') {
        return '参数错误：reason 必须是不超过 200 个码点的字符串。';
      }
      const trimmed = args.reason.trim();
      if (codePointLength(trimmed) > 200) {
        return '参数错误：reason 最多 200 个码点。';
      }
      if (trimmed.length > 0) reason = trimmed;
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;

    let task: TaskRecord | undefined;
    try {
      task = await findAuthorizedTask(ctx, taskId);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `取消任务 ${taskId} 失败：${describeTaskControlError(error)}`;
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    if (!task) return taskNotFoundText(taskId);

    const terminalText = cancelTerminalText(taskId, task.status);
    if (terminalText !== undefined) return terminalText;

    const port: TaskControlPort | undefined = ctx.taskControl;
    if (!port) return `取消任务 ${taskId} 失败：任务控制通道当前不可用。`;

    let outcome: TaskControlCancelOutcome;
    try {
      outcome = await port.cancel(taskId, reason, ctx.signal);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `取消任务 ${taskId} 失败：${describeTaskControlError(error)}`;
    }

    switch (outcome) {
      case 'not-found':
        return taskNotFoundText(taskId);
      case 'ambiguous':
        return `任务 ${taskId} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。`;
      case 'cancelled-queued':
        return `已取消排队中的任务 ${taskId}。`;
      case 'terminal': {
        // The task finished between our lookup and the cancel request: re-read
        // to report the exact terminal outcome; fail safe if it is unreadable.
        let latest: TaskRecord | undefined;
        try {
          latest = await readTask(ctx, taskId);
        } catch {
          latest = undefined;
        }
        const text = latest ? cancelTerminalText(taskId, latest.status) : undefined;
        return text ?? `任务 ${taskId} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。`;
      }
      case 'cancelled-active': {
        let confirmed = false;
        if (typeof port.waitForTerminal === 'function') {
          try {
            confirmed = await port.waitForTerminal(taskId, TASK_CANCEL_CONFIRM_TIMEOUT_MS, ctx.signal);
          } catch {
            confirmed = false;
          }
        }
        if (confirmed) {
          let latest: TaskRecord | undefined;
          try {
            latest = await readTask(ctx, taskId);
          } catch {
            latest = undefined;
          }
          if (latest && latest.status === 'cancelled') return `已取消任务 ${taskId}。`;
          const text = latest ? cancelTerminalText(taskId, latest.status) : undefined;
          if (text !== undefined) return text;
        }
        return cancelStoppingText(taskId);
      }
      default:
        return cancelStoppingText(taskId);
    }
  },
};

/* -------------------------------------------------------------------------- */
/* dsh_task_update                                                            */
/* -------------------------------------------------------------------------- */

export const dsh_task_update: MossFunctionTool = {
  name: 'concertante_voice_task_update',
  description: TASK_UPDATE_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: '要补充说明的任务 id（必须是 concertante_voice_tasks 返回的真实 taskId）。',
      },
      message: {
        type: 'string',
        description: '给正在执行或排队中任务的补充说明，1–500 个码点。',
      },
    },
    required: ['taskId', 'message'],
    additionalProperties: false,
  },
  async execute(rawArgs, ctx) {
    const args = asObject(rawArgs);
    const rawTaskId = args.taskId;
    if (typeof rawTaskId !== 'string' || rawTaskId.trim().length === 0) {
      return '参数错误：taskId 必须是非空字符串。';
    }
    const taskId = rawTaskId.trim();
    const rawMessage = args.message;
    if (typeof rawMessage !== 'string') {
      return '参数错误：message 必须是 1–500 个码点的字符串。';
    }
    const message = rawMessage.trim();
    if (message.length === 0) {
      return '参数错误：message 不能为空。';
    }
    if (codePointLength(message) > 500) {
      return '参数错误：message 最多 500 个码点。';
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;

    let task: TaskRecord | undefined;
    try {
      task = await findAuthorizedTask(ctx, taskId);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `补充说明发送失败：${describeTaskControlError(error)}`;
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    if (!task) return taskNotFoundText(taskId);

    if (isTerminalTaskStatus(task.status)) return updateEndedText(taskId);

    const port: TaskControlPort | undefined = ctx.taskControl;
    if (!port) return '补充说明发送失败：任务控制通道当前不可用。';

    let outcome: Awaited<ReturnType<TaskControlPort['update']>>;
    try {
      outcome = await port.update(taskId, message, ctx.signal);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `补充说明发送失败：${describeTaskControlError(error)}`;
    }

    switch (outcome) {
      case 'steered':
        return `已把补充说明送进任务 ${taskId} 正在执行的那一轮，后端会在当前步骤结束后看到。`;
      case 'no-open-turn':
        return `任务 ${taskId} 当前没有正在执行的一轮，无法即时补充；请等它开始后再发，或改派新任务。`;
      case 'queued-amended':
        return `任务 ${taskId} 还在排队，补充说明已并入任务目标，开始执行时生效。`;
      case 'terminal':
      case 'ambiguous':
        return updateEndedText(taskId);
      case 'not-found':
        return taskNotFoundText(taskId);
      default:
        return updateEndedText(taskId);
    }
  },
};
