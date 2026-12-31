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
import type { TaskStatus } from '../types.js';
import type { MossFunctionTool } from './ports.js';
/** Verbatim copy of `OPERATION_ABORTED_MESSAGE` in `./tools.ts` (cycle-free). */
export declare const TASK_CONTROL_OPERATION_ABORTED_MESSAGE = "\u64CD\u4F5C\u5DF2\u53D6\u6D88\uFF1A\u8BF7\u6C42\u5DF2\u4E2D\u6B62\uFF0C\u672A\u6267\u884C\u4EFB\u4F55\u5199\u5165\u6216\u53D8\u66F4\u3002";
/** Verbatim copy of `describeError` in `./tools.ts` (cycle-free). */
export declare function describeTaskControlError(error: unknown): string;
/** Hard cap for the whole not-found return text (code points), clues included. */
export declare const TASK_NOT_FOUND_MAX_CHARS = 600;
/** At most this many active visible tasks are listed as not-found candidates. */
export declare const TASK_NOT_FOUND_MAX_CANDIDATES = 3;
/**
 * Verbatim copy of `ACTIVE_TASK_STATUSES` in `./tools.ts` (cycle-free: that
 * module imports this one, so this file cannot import back). Only these
 * non-terminal statuses can still be cancelled or amended, so only they are
 * offered as not-found candidates.
 */
export declare const TASK_CONTROL_ACTIVE_STATUSES: readonly TaskStatus[];
/** One safe not-found hint: real taskId + status + target title only. */
export interface TaskNotFoundCandidate {
    readonly taskId: string;
    readonly status: TaskStatus;
    readonly targetTitle: string;
}
/**
 * R3: not-found text. With no candidate it is the original fixed sentence;
 * with 1–3 whitelisted active candidates it names each real taskId, status and
 * target session title (never the objective/result) and stays ≤600 code points.
 */
export declare function taskNotFoundText(taskId: string, candidates?: readonly TaskNotFoundCandidate[]): string;
/** Budget for confirming a local cancellation after issuing it (contract: ≤3000 ms). */
export declare const TASK_CANCEL_CONFIRM_TIMEOUT_MS = 3000;
/** Tool description for `dsh_task_cancel` (fixed contract wording). */
export declare const TASK_CANCEL_DESCRIPTION = "\u53D6\u6D88\u4E00\u4E2A\u5DF2\u6D3E\u53D1\u7684\u540E\u53F0\u4EFB\u52A1\uFF08\u6B63\u5728\u6267\u884C\u6216\u6392\u961F\u4E2D\uFF09\u3002\u6B63\u5728\u6267\u884C\u7684\u4EFB\u52A1\u4F1A\u7ACB\u5373\u88AB\u4E2D\u6B62\uFF0C\u6392\u961F\u4E2D\u7684\u4EFB\u52A1\u4F1A\u76F4\u63A5\u64A4\u51FA\u961F\u5217\u3002taskId \u5FC5\u987B\u662F concertante_voice_tasks \u8FD4\u56DE\u7684\u771F\u5B9E\u5B8C\u6574\u4EFB\u52A1 id\uFF08\u5F62\u5982 vt-\u2026\uFF09\u6216\u8BE5\u4EFB\u52A1\u5B8C\u6574\u7684 delegationId\uFF08\u5F62\u5982 dlg_\u2026\uFF09\uFF1B\u4E0D\u786E\u5B9A\u65F6\u5148\u8C03\u7528 concertante_voice_tasks \u67E5\u770B\u3002\u7ED3\u679C\u4E0D\u786E\u5B9A\u7684\u4EFB\u52A1\u65E0\u6CD5\u786E\u8BA4\u662F\u5426\u5DF2\u505C\u6B62\uFF0C\u8BF7\u8BA9\u7528\u6237\u5230\u76EE\u6807\u4F1A\u8BDD\u91CC\u786E\u8BA4\u3002\u53EA\u6709\u672C\u5DE5\u5177\u8FD4\u56DE\"\u5DF2\u53D6\u6D88\"\u6216\u6536\u5230\u8BE5\u4EFB\u52A1\u7684\u6700\u7EC8\u56DE\u6267\u65F6\uFF0C\u624D\u53EF\u4EE5\u8BF4\u4EFB\u52A1\u5DF2\u53D6\u6D88\uFF1B\u8FD4\u56DE\"\u6B63\u5728\u505C\u6B62\"\u65F6\u53EA\u8BF4\u6B63\u5728\u505C\u6B62\uFF1B\u8FD4\u56DE\"\u672A\u627E\u5230\"\u65F6\u53EF\u4EE5\u91CD\u65B0\u8C03\u7528 concertante_voice_tasks \u53D6\u771F\u5B9E id \u518D\u91CD\u8BD5\u4E00\u6B21\u3002";
/** Tool description for `dsh_task_update` (fixed contract wording). */
export declare const TASK_UPDATE_DESCRIPTION = "\u7ED9\u4E00\u4E2A\u5DF2\u6D3E\u53D1\u7684\u540E\u53F0\u4EFB\u52A1\u8865\u5145\u8BF4\u660E\u3002\u6B63\u5728\u6267\u884C\u7684\u4EFB\u52A1\uFF1A\u8BF4\u660E\u4F1A\u63D2\u5165\u5B83\u6B63\u5728\u8FDB\u884C\u7684\u90A3\u4E00\u8F6E\u3002\u8FD8\u5728\u6392\u961F\uFF08\u5C1A\u672A\u5F00\u59CB\uFF09\u7684\u4EFB\u52A1\uFF1A\u8BF4\u660E\u4F1A\u5E76\u5165\u4EFB\u52A1\u76EE\u6807\uFF0C\u7B49\u5B83\u5F00\u59CB\u6267\u884C\u65F6\u4E00\u5E76\u751F\u6548\u3002 taskId \u987B\u4E3A\u5B8C\u6574\u7684 vt-\u2026 \u6216 dlg_\u2026\uFF0C\u4E0D\u786E\u5B9A\u5148\u67E5 concertante_voice_tasks\u3002\u5DF2\u7ED3\u675F\u7684\u4EFB\u52A1\u4E0D\u63A5\u53D7\u8865\u5145\uFF0C\u8BF7\u6539\u6D3E\u65B0\u4EFB\u52A1\u3002\u7528\u6237\u5BF9\u4EFB\u52A1\u6709\u8865\u5145\u3001\u8C03\u6574\u3001\u4FEE\u6B63\u65F6\u8C03\u7528\u6B64\u5DE5\u5177\uFF1B\u5DE5\u5177\u8FD4\u56DE\u6210\u529F\u624D\u7B97\u8865\u5145\u751F\u6548\uFF1Bmessage \u7528\u4E00\u4E24\u53E5\u8BDD\u5199\u6E05\u7528\u6237\u8865\u5145\u7684\u8981\u6C42\u6216\u66F4\u6B63\u3002";
export declare const dsh_task_cancel: MossFunctionTool;
export declare const dsh_task_update: MossFunctionTool;
