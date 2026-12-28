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

/** Hard cap for the whole not-found return text (code points), clues included. */
export const TASK_NOT_FOUND_MAX_CHARS = 600;
/** At most this many active visible tasks are listed as not-found candidates. */
export const TASK_NOT_FOUND_MAX_CANDIDATES = 3;

/**
 * Verbatim copy of `ACTIVE_TASK_STATUSES` in `./tools.ts` (cycle-free: that
 * module imports this one, so this file cannot import back). Only these
 * non-terminal statuses can still be cancelled or amended, so only they are
 * offered as not-found candidates.
 */
export const TASK_CONTROL_ACTIVE_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'waiting_user',
  'waiting_credential',
];

/** One safe not-found hint: real taskId + status + target title only. */
export interface TaskNotFoundCandidate {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly targetTitle: string;
}

function isActiveTaskStatus(status: unknown): boolean {
  return typeof status === 'string' && (TASK_CONTROL_ACTIVE_STATUSES as readonly string[]).includes(status);
}

function updatedAtOf(task: TaskRecord): number {
  return typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt) ? task.updatedAt : 0;
}

/** Code-point-safe clamp (identical behaviour to `clampCodePoints` in tools.ts). */
function clampCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('')}…`;
}

function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '运行中';
    case 'waiting_user':
      return '等待用户回答';
    case 'waiting_credential':
      return '等待凭据';
    default:
      return status;
  }
}

function notFoundCandidateItem(candidate: TaskNotFoundCandidate, titleMax: number): string {
  const rawTitle = typeof candidate.targetTitle === 'string' ? candidate.targetTitle.replace(/\s+/g, ' ').trim() : '';
  const title = clampCodePoints(rawTitle.length > 0 ? rawTitle : '未命名会话', titleMax);
  const taskIdText = clampCodePoints(String(candidate.taskId), 80);
  return `${taskIdText}（${taskStatusLabel(candidate.status)}，《${title}》）`;
}

const NOT_FOUND_FALLBACK_TAIL = '可调用 concertante_voice_tasks（不带参数）查看最近任务的精简列表。';

/**
 * R3 shared candidate rendering: keep only whitelisted active candidates
 * (at most 3, newest-first order supplied by the collector), render them as
 * `taskId（状态，《会话标题》）` items joined by `、`, and keep the whole text
 * within the hard cap. Long titles are clamped first (48→2); if the text still
 * exceeds the cap, the least recently updated candidates are dropped from the
 * tail. `build` wraps the rendered items into the full sentence; `undefined`
 * means there were no candidates or not even the first one fits. Both the
 * not-found text and the terminal/ambiguous recovery hint go through here.
 */
function boundedCandidateText(
  candidates: readonly TaskNotFoundCandidate[],
  build: (items: string[]) => string,
): string | undefined {
  const active = candidates
    .filter((candidate) => candidate !== null && typeof candidate === 'object' && isActiveTaskStatus(candidate.status))
    .slice(0, TASK_NOT_FOUND_MAX_CANDIDATES);
  if (active.length === 0) return undefined;
  for (const titleMax of [48, 24, 12, 6, 2]) {
    const items = active.map((candidate) => notFoundCandidateItem(candidate, titleMax));
    const text = build(items);
    if (codePointLength(text) <= TASK_NOT_FOUND_MAX_CHARS) return text;
  }
  for (let count = active.length; count >= 1; count -= 1) {
    const items = active.slice(0, count).map((candidate) => notFoundCandidateItem(candidate, 2));
    const text = build(items);
    if (codePointLength(text) <= TASK_NOT_FOUND_MAX_CHARS) return text;
  }
  return undefined;
}

/**
 * R3: not-found text. With no candidate it is the original fixed sentence;
 * with 1–3 whitelisted active candidates it names each real taskId, status and
 * target session title (never the objective/result) and stays ≤600 code points.
 */
export function taskNotFoundText(taskId: string, candidates: readonly TaskNotFoundCandidate[] = []): string {
  const displayId = clampCodePoints(taskId, 120);
  const fallback = `未找到任务 ${displayId}。${NOT_FOUND_FALLBACK_TAIL}`;
  const intro = `未找到任务 ${displayId}。真实 taskId 形如 vt-…（也接受该任务的 delegationId，形如 dlg_…）。当前可取消/可补充的任务：`;
  const outro = '。请直接用上面的真实 id 重试。';
  const text = boundedCandidateText(candidates, (items) => `${intro}${items.join('、')}${outro}`);
  return text ?? clampCodePoints(fallback, TASK_NOT_FOUND_MAX_CHARS);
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

/**
 * The control port reports the run is ending or already ended (cancel
 * requested / `cancelling` / `finishing`): the task can no longer take a
 * supplement. Kept distinct from `updateEndedText` (a record that is already
 * terminal) so a task that is still winding down is not reported as finished.
 */
function updateEndingText(taskId: string): string {
  return `任务 ${taskId} 正在取消或已结束，无法补充说明；请改派新任务。`;
}

/** m-1: `ambiguous` is not "ended": a supplement may still land, or not. */
function updateAmbiguousText(taskId: string): string {
  return `任务 ${taskId} 的结果不确定，无法确认是否还能补充；请让用户到目标会话里确认。`;
}

/**
 * Waiting-task wording: only when the task snapshot we read is actually in
 * `waiting_user` / `waiting_credential`; an unknown status adds nothing.
 */
function waitingTaskNote(task: TaskRecord): string {
  return task.status === 'waiting_user' || task.status === 'waiting_credential'
    ? '（任务正在等待审批或回答，审批结束后才会被看到）'
    : '';
}

function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'ambiguous';
}

/** Budget for confirming a local cancellation after issuing it (contract: ≤3000 ms). */
export const TASK_CANCEL_CONFIRM_TIMEOUT_MS = 3000;

/** Tool description for `dsh_task_cancel` (fixed contract wording). */
export const TASK_CANCEL_DESCRIPTION =
  '取消一个已派发的后台任务（正在执行或排队中）。正在执行的任务会立即被中止，排队中的任务会直接撤出队列。taskId 必须是 concertante_voice_tasks 返回的真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）；不确定时先调用 concertante_voice_tasks 查看。结果不确定的任务无法确认是否已停止，请让用户到目标会话里确认。只有本工具返回"已取消"或收到该任务的最终回执时，才可以说任务已取消；返回"正在停止"时只说正在停止；返回"未找到"时可以重新调用 concertante_voice_tasks 取真实 id 再重试一次。';

/** Tool description for `dsh_task_update` (fixed contract wording). */
export const TASK_UPDATE_DESCRIPTION =
  '给一个已派发的后台任务补充说明。正在执行的任务：说明会插入它正在进行的那一轮。还在排队（尚未开始）的任务：说明会并入任务目标，等它开始执行时一并生效。 taskId 须为完整的 vt-… 或 dlg_…，不确定先查 concertante_voice_tasks。已结束的任务不接受补充，请改派新任务。用户对任务有补充、调整、修正时调用此工具；工具返回成功才算补充生效；message 用一两句话写清用户补充的要求或更正。';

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

async function readTaskList(ctx: SessionToolContext): Promise<readonly TaskRecord[]> {
  const tasks = ctx.tasks;
  if (!tasks) return [];
  const listed = await tasks.list();
  return Array.isArray(listed) ? (listed as readonly TaskRecord[]) : [];
}

/** Result of a successful lookup, including which identifier actually matched. */
interface TaskResolution {
  readonly task: TaskRecord;
  /** The exact string the caller passed (a real taskId or a delegationId alias). */
  readonly requestedId: string;
  readonly matchedBy: 'taskId' | 'delegationId';
}

function isTombstoneTask(task: TaskRecord): boolean {
  return typeof task.taskId === 'string' && task.taskId.startsWith('vt-tombstone-');
}

/**
 * R2 alias rule: only an unambiguous full `delegationId` match resolves.
 * Among multiple records carrying that delegationId, live (non-`vt-tombstone-`)
 * records win over tombstones, then the newest `updatedAt` wins. A tie for the
 * newest within the winning pool is ambiguous → undefined (never guess).
 */
function pickTaskByDelegationId(records: readonly TaskRecord[], delegationId: string): TaskRecord | undefined {
  const matches = records.filter(
    (task): task is TaskRecord =>
      task !== null && typeof task === 'object' && task.delegationId === delegationId,
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  const live = matches.filter((task) => !isTombstoneTask(task));
  const pool = live.length > 0 ? live : matches;
  let best: TaskRecord | undefined;
  let bestUpdatedAt = Number.NEGATIVE_INFINITY;
  let tied = false;
  for (const task of pool) {
    const updatedAt = updatedAtOf(task);
    if (updatedAt > bestUpdatedAt) {
      best = task;
      bestUpdatedAt = updatedAt;
      tied = false;
    } else if (updatedAt === bestUpdatedAt) {
      tied = true;
    }
  }
  return tied ? undefined : best;
}

/**
 * Look up the identifier and re-check the resolved record's target session
 * against the live whitelist exactly like `dsh_tasks`: a task whose target
 * left the whitelist is reported as not found (never disclosed or acted upon).
 * An exact `taskId` lookup wins; only when it misses is the full input tried as
 * a `delegationId` alias. Throws only on abort-like read errors or unexpected
 * `tasks.get` / `tasks.list` failures (callers map those).
 */
async function findAuthorizedTask(ctx: SessionToolContext, identifier: string): Promise<TaskResolution | undefined> {
  let task = await readTask(ctx, identifier);
  let matchedBy: 'taskId' | 'delegationId' = 'taskId';
  if (!task) {
    const listed = await readTaskList(ctx);
    if (ctx.signal?.aborted) return undefined;
    task = pickTaskByDelegationId(listed, identifier);
    if (!task) return undefined;
    matchedBy = 'delegationId';
  }
  const allowed = await currentAllowedIdSet(ctx);
  if (ctx.signal?.aborted) return undefined;
  if (!allowed.has(task.targetSessionId)) return undefined;
  return { task, requestedId: identifier, matchedBy };
}

/**
 * R3 candidate collection: whitelisted, non-terminal tasks only, newest
 * `updatedAt` first, at most 3. Only taskId/status/targetTitle are carried;
 * objective/result never leave through a not-found hint. A list failure yields
 * no candidates (caller falls back to the original sentence); abort-like
 * errors propagate. `excludeTaskId` (M2) drops the task whose outcome just
 * proved non-actionable even when its stored record still reads active, so it
 * is never offered back to the caller as a candidate; exclusion happens before
 * the ≤3 cap so other live tasks can fill the slots.
 */
async function collectNotFoundCandidates(
  ctx: SessionToolContext,
  excludeTaskId?: string,
): Promise<TaskNotFoundCandidate[]> {
  const tasks = ctx.tasks;
  if (!tasks) return [];
  const listed = await tasks.list();
  if (ctx.signal?.aborted) return [];
  const all = Array.isArray(listed) ? (listed as readonly TaskRecord[]) : [];
  if (all.length === 0) return [];
  const allowed = await currentAllowedIdSet(ctx);
  if (ctx.signal?.aborted) return [];
  const visibleActive = all.filter(
    (task): task is TaskRecord =>
      task !== null &&
      typeof task === 'object' &&
      typeof task.taskId === 'string' &&
      task.taskId.length > 0 &&
      allowed.has(task.targetSessionId) &&
      isActiveTaskStatus(task.status),
  );
  visibleActive.sort((a, b) => updatedAtOf(b) - updatedAtOf(a));
  return visibleActive
    .filter((task) => excludeTaskId === undefined || task.taskId !== excludeTaskId)
    .slice(0, TASK_NOT_FOUND_MAX_CANDIDATES)
    .map((task) => ({
    taskId: task.taskId,
    status: task.status,
    targetTitle: typeof task.targetTitle === 'string' ? task.targetTitle : '',
  }));
}

/** Shared not-found branch for both tools (lookup miss and port 'not-found'). */
async function taskNotFoundFor(ctx: SessionToolContext, taskId: string): Promise<string> {
  let candidates: TaskNotFoundCandidate[] = [];
  try {
    candidates = await collectNotFoundCandidates(ctx);
  } catch (error) {
    if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    candidates = [];
  }
  if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
  return taskNotFoundText(taskId, candidates);
}

/**
 * Recovery hint for a terminal/ambiguous result: append the currently
 * actionable (whitelisted, non-terminal, newest-first, ≤3) tasks after the
 * fixed sentence so the model can retry against a live task instead of giving
 * up. `prefix` is the verbatim fixed sentence with any alias note already
 * inserted; with no candidates the returned text is exactly that prefix.
 * `currentTaskId` (the resolved real taskId) is always excluded from the
 * candidates: the task that just got a terminal/ambiguous outcome must never
 * be offered back as actionable. Title clamping / tail dropping / the ≤600
 * code-point cap are shared with the not-found text through
 * `boundedCandidateText`.
 */
async function withRecoveryCandidates(
  ctx: SessionToolContext,
  prefix: string,
  action: '可补充' | '可取消',
  currentTaskId: string,
): Promise<string> {
  const fallback = clampCodePoints(prefix, TASK_NOT_FOUND_MAX_CHARS);
  let candidates: TaskNotFoundCandidate[] = [];
  try {
    // M2: never re-offer the task that was just judged non-actionable, even
    // when its stored record still reads active (cancelling/finishing race).
    candidates = await collectNotFoundCandidates(ctx, currentTaskId);
  } catch (error) {
    if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    candidates = [];
  }
  if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
  const text = boundedCandidateText(candidates, (items) => `${prefix}当前${action}的任务：${items.join('、')}。`);
  return text ?? fallback;
}

/**
 * When a delegationId alias resolved, say so and name the real taskId the
 * response already uses, e.g. `已取消任务 vt-…（按 delegationId dlg_… 匹配）。`
 */
function withAliasNote(text: string, resolution: TaskResolution): string {
  if (resolution.matchedBy !== 'delegationId') return text;
  const note = `（按 delegationId ${resolution.requestedId} 匹配）`;
  return text.endsWith('。') ? `${text.slice(0, -1)}${note}。` : `${text}${note}`;
}

/* -------------------------------------------------------------------------- */
/* dsh_task_cancel                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Success classification for a task-control output, by the fixed return-text
 * prefix only. Used for the dispatch-promise watchdog: failed / not-found /
 * terminal / aborted outputs must never count as a backend action.
 */
function isTaskCancelSuccessText(output: string): boolean {
  return typeof output === 'string' && (output.startsWith('已取消') || output.startsWith('已对任务 '));
}

function isTaskUpdateSuccessText(output: string): boolean {
  return typeof output === 'string'
    && (output.startsWith('已把补充说明送进') || output.includes('还在排队，补充说明已并入'));
}

/** `dsh_task_cancel` body; `execute` reports the outcome from its single exit. */
async function executeTaskCancel(
  rawArgs: Record<string, unknown>,
  ctx: SessionToolContext,
  onResolvedTaskId?: (taskId: string) => void,
): Promise<string> {
    const args = asObject(rawArgs);
    const rawTaskId = args.taskId;
    if (typeof rawTaskId !== 'string' || rawTaskId.trim().length === 0) {
      return '参数错误：taskId 必须是非空字符串。';
    }
    const requestedId = rawTaskId.trim();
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

    let resolution: TaskResolution | undefined;
    try {
      resolution = await findAuthorizedTask(ctx, requestedId);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `取消任务 ${requestedId} 失败：${describeTaskControlError(error)}`;
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    if (!resolution) return taskNotFoundFor(ctx, requestedId);

    const resolved = resolution;
    // R2: every downstream call and text uses the resolved REAL taskId, even
    // when the caller passed a delegationId alias.
    const taskId = resolved.task.taskId;
    try {
      onResolvedTaskId?.(taskId);
    } catch {
      /* reporting the resolved id must never affect the tool result */
    }
    const withNote = (text: string): string => withAliasNote(text, resolved);

    const terminalText = cancelTerminalText(taskId, resolved.task.status);
    if (terminalText !== undefined) return withRecoveryCandidates(ctx, withNote(terminalText), '可取消', taskId);

    const port: TaskControlPort | undefined = ctx.taskControl;
    if (!port) return withNote(`取消任务 ${taskId} 失败：任务控制通道当前不可用。`);

    let outcome: TaskControlCancelOutcome;
    try {
      outcome = await port.cancel(taskId, reason, ctx.signal);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return withNote(`取消任务 ${taskId} 失败：${describeTaskControlError(error)}`);
    }

    switch (outcome) {
      case 'not-found':
        return taskNotFoundFor(ctx, requestedId);
      case 'ambiguous':
        return withRecoveryCandidates(
          ctx,
          withNote(`任务 ${taskId} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。`),
          '可取消',
          taskId,
        );
      case 'cancelled-queued':
        return withNote(`已取消排队中的任务 ${taskId}。`);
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
        return withRecoveryCandidates(
          ctx,
          withNote(text ?? `任务 ${taskId} 的结果不确定，无法确认是否已停止；请让用户到目标会话里确认。`),
          '可取消',
          taskId,
        );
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
          if (latest && latest.status === 'cancelled') return withNote(`已取消任务 ${taskId}。`);
          const text = latest ? cancelTerminalText(taskId, latest.status) : undefined;
          if (text !== undefined) return withRecoveryCandidates(ctx, withNote(text), '可取消', taskId);
        }
        return withNote(cancelStoppingText(taskId));
      }
      default:
        return withNote(cancelStoppingText(taskId));
    }
}

export const dsh_task_cancel: MossFunctionTool = {
  name: 'concertante_voice_task_cancel',
  description: TASK_CANCEL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: '要取消的任务 id：必须是真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）。',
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
    let resolvedTaskId: string | undefined;
    const output = await executeTaskCancel(rawArgs, ctx, (taskId) => {
      resolvedTaskId = taskId;
    });
    ctx.taskControlOutcome?.('cancel', isTaskCancelSuccessText(output), resolvedTaskId);
    return output;
  },
};

/* -------------------------------------------------------------------------- */
/* dsh_task_update                                                            */
/* -------------------------------------------------------------------------- */

/** `dsh_task_update` body; `execute` reports the outcome from its single exit. */
async function executeTaskUpdate(
  rawArgs: Record<string, unknown>,
  ctx: SessionToolContext,
  onResolvedTaskId?: (taskId: string) => void,
): Promise<string> {
    const args = asObject(rawArgs);
    const rawTaskId = args.taskId;
    if (typeof rawTaskId !== 'string' || rawTaskId.trim().length === 0) {
      return '参数错误：taskId 必须是非空字符串。';
    }
    const requestedId = rawTaskId.trim();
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

    let resolution: TaskResolution | undefined;
    try {
      resolution = await findAuthorizedTask(ctx, requestedId);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return `补充说明发送失败：${describeTaskControlError(error)}`;
    }
    if (ctx.signal?.aborted) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
    if (!resolution) return taskNotFoundFor(ctx, requestedId);

    const resolved = resolution;
    // R2: every downstream call and text uses the resolved REAL taskId.
    const task = resolved.task;
    const taskId = task.taskId;
    try {
      onResolvedTaskId?.(taskId);
    } catch {
      /* reporting the resolved id must never affect the tool result */
    }
    const withNote = (text: string): string => withAliasNote(text, resolved);

    // m-1: ambiguous is not "ended" — say the supplement's fate is unknown.
    if (task.status === 'ambiguous') {
      return withRecoveryCandidates(ctx, withNote(updateAmbiguousText(taskId)), '可补充', taskId);
    }
    if (isTerminalTaskStatus(task.status)) {
      return withRecoveryCandidates(ctx, withNote(updateEndedText(taskId)), '可补充', taskId);
    }

    const port: TaskControlPort | undefined = ctx.taskControl;
    if (!port) return withNote('补充说明发送失败：任务控制通道当前不可用。');

    let outcome: Awaited<ReturnType<TaskControlPort['update']>>;
    try {
      outcome = await port.update(taskId, message, ctx.signal);
    } catch (error) {
      if (isAbortLike(error, ctx.signal)) return TASK_CONTROL_OPERATION_ABORTED_MESSAGE;
      return withNote(`补充说明发送失败：${describeTaskControlError(error)}`);
    }

    // Only a waiting snapshot adds this; any other/unknown status adds nothing.
    const waitingNote = waitingTaskNote(task);
    switch (outcome) {
      case 'steered':
        return withNote(`已把补充说明送进任务 ${taskId} 正在执行的那一轮，后端会在当前步骤结束后看到。${waitingNote}`);
      case 'no-open-turn':
        return withNote(`任务 ${taskId} 当前没有可补充的正在执行的一轮，暂时无法补充；请稍后重试，或改派新任务。`);
      case 'queued-amended':
        return withNote(`任务 ${taskId} 还在排队，补充说明已并入任务目标，开始执行时生效。${waitingNote}`);
      case 'ambiguous':
        return withRecoveryCandidates(ctx, withNote(updateAmbiguousText(taskId)), '可补充', taskId);
      case 'terminal':
        return withRecoveryCandidates(ctx, withNote(updateEndingText(taskId)), '可补充', taskId);
      case 'not-found':
        return taskNotFoundFor(ctx, requestedId);
      default:
        return withRecoveryCandidates(ctx, withNote(updateEndedText(taskId)), '可补充', taskId);
    }
}

export const dsh_task_update: MossFunctionTool = {
  name: 'concertante_voice_task_update',
  description: TASK_UPDATE_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: '要补充说明的任务 id：必须是真实完整任务 id（形如 vt-…）或该任务完整的 delegationId（形如 dlg_…）。',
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
    let resolvedTaskId: string | undefined;
    const output = await executeTaskUpdate(rawArgs, ctx, (taskId) => {
      resolvedTaskId = taskId;
    });
    ctx.taskControlOutcome?.('update', isTaskUpdateSuccessText(output), resolvedTaskId);
    return output;
  },
};
