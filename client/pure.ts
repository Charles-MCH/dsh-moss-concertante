/**
 * Pure, side-effect-free logic shared by the overlay and the settings page.
 *
 * Nothing here touches React, the DOM or the dictionaries, so the compiled
 * module can be unit-tested under plain Node (`client/__tests__/pure.test.mjs`).
 * Every rule mirrors the Host: `buildAnswers` follows
 * `validateQuestionAnswers` in `src/sessions/tools.ts`, and the credential-ref
 * / profile limits follow `src/store.ts`. The Host stays authoritative; these
 * checks only give immediate feedback.
 */
import type {
  AskOption,
  AskQuestion,
  CallState,
  CredentialCaller,
  CredentialRequestNotice,
  InteractionIntent,
  PendingInteraction,
  ProfileLimits,
  ProfileRange,
  ProgressView,
  QuestionAnswer,
  TaskView,
  TranscriptEntry,
  VoiceProfile,
  VoiceState,
} from './types';
import type { DictKey, Translate } from './i18n';

/* -------------------------------------------------------------------------- */
/* Call state                                                                  */
/* -------------------------------------------------------------------------- */

export type Tone = 'idle' | 'info' | 'success' | 'warn' | 'danger';
export type CallIcon = 'mic' | 'wave' | 'pause' | 'spinner' | 'offline' | 'error';

export interface CallStateMeta {
  tone: Tone;
  /** Dictionary key of the state label. */
  labelKey: string;
  icon: CallIcon;
  /** A MOSS call exists (start/stop are meaningful). */
  live: boolean;
  /** The Host is still working towards a usable connection. */
  busy: boolean;
}

const CALL_STATES: readonly CallState[] = ['idle', 'connecting', 'attached', 'paused', 'reconnecting', 'offline', 'error'];

const CALL_STATE_META: Readonly<Record<CallState, CallStateMeta>> = {
  idle: { tone: 'idle', labelKey: 'state.idle', icon: 'mic', live: false, busy: false },
  connecting: { tone: 'warn', labelKey: 'state.connecting', icon: 'spinner', live: true, busy: true },
  attached: { tone: 'success', labelKey: 'state.attached', icon: 'wave', live: true, busy: false },
  paused: { tone: 'info', labelKey: 'state.paused', icon: 'pause', live: true, busy: false },
  reconnecting: { tone: 'warn', labelKey: 'state.reconnecting', icon: 'spinner', live: true, busy: true },
  offline: { tone: 'idle', labelKey: 'state.offline', icon: 'offline', live: false, busy: false },
  error: { tone: 'danger', labelKey: 'state.error', icon: 'error', live: false, busy: false },
};

export function isCallState(value: unknown): value is CallState {
  return typeof value === 'string' && (CALL_STATES as readonly string[]).includes(value);
}

export function callStateMeta(state: CallState): CallStateMeta {
  return CALL_STATE_META[state];
}

/* -------------------------------------------------------------------------- */
/* Last-error display                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Defense in depth for the overlay error banner: known append-rejection codes
 * whose raw server message ("request could not be accepted") is not actionable
 * get a localized, friendly line instead. Every other error keeps the Host
 * message verbatim. After the Host fix these codes no longer reach lastError;
 * this mapping only protects against an older Host or an unexpected path.
 */
export const LAST_ERROR_MESSAGE_KEYS: Readonly<Partial<Record<string, DictKey>>> = {
  delegation_terminal: 'error.code.delegation_terminal',
  unknown_delegation_id: 'error.code.unknown_delegation_id',
  content_too_long: 'error.code.content_too_long',
  invalid_content: 'error.code.invalid_content',
};

/** Locale key for a known error code, or null when the raw Host message should be shown. */
export function lastErrorMessageKey(code: unknown): DictKey | null {
  if (typeof code !== 'string' || code.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(LAST_ERROR_MESSAGE_KEYS, code)) return null;
  return LAST_ERROR_MESSAGE_KEYS[code] ?? null;
}

export interface LastErrorDisplay {
  /** Localized banner line: mapped copy for known codes, otherwise "错误：<message>". */
  text: string;
  /** Machine-readable code shown in small print, or null when the Host sent none. */
  code: string | null;
  /** True when the friendly mapping replaced the raw Host message. */
  mapped: boolean;
}

/**
 * Normalize a `lastError` for rendering. Unknown codes keep the existing
 * `status.lastError` template with the Host message; known append-rejection
 * codes render the mapped copy and keep the code for the small print.
 */
export function normalizeLastError(raw: unknown, t: Translate): LastErrorDisplay | null {
  if (!isRecord(raw) || typeof raw.message !== 'string') return null;
  const code = typeof raw.code === 'string' && raw.code.length > 0 ? raw.code : null;
  const key = lastErrorMessageKey(code);
  return {
    text: key !== null ? t(key) : t('status.lastError', { message: raw.message }),
    code,
    mapped: key !== null,
  };
}

/* -------------------------------------------------------------------------- */
/* Tasks                                                                       */
/* -------------------------------------------------------------------------- */

const ACTIVE_TASK_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'waiting_user', 'waiting_credential']);

export function isActiveTaskStatus(status: string): boolean {
  return ACTIVE_TASK_STATUSES.has(status);
}

export function taskTone(status: string): Tone {
  switch (status) {
    case 'running':
      return 'info';
    case 'waiting_user':
    case 'waiting_credential':
    case 'ambiguous':
      return 'warn';
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    default:
      return 'idle';
  }
}

/** Active tasks first, then most recently updated. */
export function sortTasks(tasks: readonly TaskView[]): TaskView[] {
  return [...tasks].sort((left, right) => {
    const active = Number(isActiveTaskStatus(right.status)) - Number(isActiveTaskStatus(left.status));
    if (active !== 0) return active;
    return right.updatedAt - left.updatedAt;
  });
}

/* -------------------------------------------------------------------------- */
/* Collapsible lists                                                           */
/* -------------------------------------------------------------------------- */

export type CollapsibleList = 'sessions' | 'tasks';

/** localStorage keys for the persisted collapsed/expanded preference. */
export const COLLAPSED_STORAGE_KEYS: Readonly<Record<CollapsibleList, string>> = {
  sessions: 'mlg.ui.sessionsCollapsed',
  tasks: 'mlg.ui.tasksCollapsed',
};

/**
 * Normalize a persisted "collapsed" preference. Only an explicit boolean-ish
 * value expands the list; a missing, malformed or foreign value falls back to
 * the first-visit default (collapsed), so corrupted storage never breaks the
 * compact layout.
 */
export function normalizeCollapsed(raw: unknown, fallback = true): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

export interface TaskSummary {
  total: number;
  active: number;
}

/** Count all tasks and the ones still active (same active rule as sortTasks). */
export function summarizeTasks(tasks: readonly Pick<TaskView, 'status'>[]): TaskSummary {
  let active = 0;
  for (const task of tasks) {
    if (isActiveTaskStatus(task.status)) active += 1;
  }
  return { total: tasks.length, active };
}

export interface WhitelistSummary {
  selected: number;
  total: number;
}

/** Selected whitelist ids vs. all selectable sessions, for the fold summary. */
export function summarizeWhitelist(available: readonly unknown[], allowed: readonly string[]): WhitelistSummary {
  return { selected: allowed.length, total: available.length };
}

/* -------------------------------------------------------------------------- */
/* Formatting                                                                  */
/* -------------------------------------------------------------------------- */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** `m:ss`, or `h:mm:ss` past an hour. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  return `${minutes}:${pad2(seconds)}`;
}

/** Local `HH:MM:SS`. */
export function formatClock(at: number): string {
  const date = new Date(at);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Local `YYYY-MM-DD HH:MM`. */
export function formatDateTime(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Single-line clip with an ellipsis. */
export function clipText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : `${chars.slice(0, maxChars).join('')}…`;
}

/** Collapse whitespace and clip to one line (for a preview beside a full block). */
export function oneLine(text: string, maxChars: number): string {
  return clipText(text.replace(/\s+/gu, ' ').trim(), maxChars);
}

/** Pretty JSON with a hard character cap; never throws. */
export function summarizeJson(value: unknown, maxChars = 600): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return clipText(text, maxChars);
}

export function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

/* -------------------------------------------------------------------------- */
/* Approval facts (original payload, never a MOSS paraphrase)                  */
/* -------------------------------------------------------------------------- */

export interface ApprovalFacts {
  toolName: string | null;
  callId: string | null;
  reason: string | null;
  displayReason: string | null;
  /**
   * The original tool arguments as JSON when the Host attached
   * `payload.toolArguments` (looked up by `callId`); null otherwise, because
   * DSH's approval event does not duplicate the arguments of an already
   * presented tool call.
   */
  toolArguments: string | null;
  /** The complete original request object as JSON. */
  raw: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * Extract the original approval facts the Host exposes. The bridge payload is
 * `{toolName, callId, reason, displayReason?}` plus the optional
 * `toolArguments` the Host resolves by `callId`; whatever else it carries
 * stays visible in `raw`.
 */
/**
 * Render `payload.toolArguments` as display text: the Host sends the raw JSON
 * string it found for the `callId` (pretty-printed here when it parses), an
 * object is pretty-printed directly, and null/undefined means "not provided".
 */
function argumentsText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return null;
    try {
      // A8: the expanded approval view shows the COMPLETE arguments. No
      // character clip is applied here; only the single-line preview in the
      // approval card is truncated (oneLine(..., 160)).
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return value;
    }
  }
  return summarizeJson(value, Number.POSITIVE_INFINITY);
}

export function approvalFacts(entry: PendingInteraction): ApprovalFacts {
  const payload = isRecord(entry.payload) ? entry.payload : {};
  const display = payload.displayReason;
  return {
    toolName: textOrNull(entry.toolName) ?? textOrNull(payload.toolName),
    callId: textOrNull(payload.callId),
    reason: textOrNull(payload.reason),
    displayReason: typeof display === 'string' ? textOrNull(display) : display === undefined || display === null ? null : summarizeJson(display, 400),
    toolArguments: argumentsText(payload.toolArguments),
    // A8: the original request in the expanded <details> is shown in full.
    raw: summarizeJson(entry.payload, Number.POSITIVE_INFINITY),
  };
}

/* -------------------------------------------------------------------------- */
/* Question answers                                                            */
/* -------------------------------------------------------------------------- */

export interface AnswerDraft {
  selected: Record<string, string[]>;
  custom: Record<string, string>;
}

export function emptyDraft(): AnswerDraft {
  return { selected: {}, custom: {} };
}

/** Toggle one option label; single-select questions keep at most one label. */
export function toggleOption(draft: AnswerDraft, question: AskQuestion, label: string): AnswerDraft {
  const current = draft.selected[question.id] ?? [];
  let next: string[];
  if (question.multiSelect === true) {
    next = current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label];
  } else {
    next = current.includes(label) ? [] : [label];
  }
  return { ...draft, selected: { ...draft.selected, [question.id]: next } };
}

export function setCustom(draft: AnswerDraft, questionId: string, text: string): AnswerDraft {
  return { ...draft, custom: { ...draft.custom, [questionId]: text } };
}

export type AnswerDraftUpdater = (updater: (current: AnswerDraft) => AnswerDraft) => void;

export interface CustomAnswerEvent {
  /** React nulls this after the event handler returns; read it synchronously. */
  readonly currentTarget: { readonly value: string } | null;
}

/**
 * Build the textarea onChange handler for a custom answer. The text is read
 * synchronously inside the event callback: React nulls `event.currentTarget`
 * after dispatch, while the state updater may run later (during a render), so
 * the updater must only close over the captured string.
 */
export function createCustomAnswerHandler(
  questionId: string,
  updateDraft: AnswerDraftUpdater,
): (event: CustomAnswerEvent) => void {
  return (event) => {
    const target = event.currentTarget;
    if (target === null) return;
    const value = target.value;
    updateDraft((current) => setCustom(current, questionId, value));
  };
}

export type AnswerIssueCode = 'empty' | 'invalid-option' | 'single-select';

export type BuildAnswersResult =
  | { ok: true; answers: QuestionAnswer[] }
  | { ok: false; questionId: string; code: AnswerIssueCode };

/**
 * Validate a draft against the original questions, mirroring the Host's
 * `validateQuestionAnswers`: every question answered exactly once, selected
 * labels must be existing options, single-select allows at most one, and an
 * answer needs either a selection or free text.
 */
export function buildAnswers(questions: readonly AskQuestion[], draft: AnswerDraft): BuildAnswersResult {
  const answers: QuestionAnswer[] = [];
  for (const question of questions) {
    const rawSelected = draft.selected[question.id] ?? [];
    const options = Array.isArray(question.options) ? question.options : [];
    const labels = new Set(options.map((option) => option.label));
    const selected: string[] = [];
    for (const label of rawSelected) {
      if (options.length === 0 || !labels.has(label)) return { ok: false, questionId: question.id, code: 'invalid-option' };
      if (!selected.includes(label)) selected.push(label);
    }
    if (question.multiSelect !== true && selected.length > 1) {
      return { ok: false, questionId: question.id, code: 'single-select' };
    }
    const custom = (draft.custom[question.id] ?? '').trim();
    if (selected.length === 0 && custom.length === 0) return { ok: false, questionId: question.id, code: 'empty' };
    answers.push({ id: question.id, selected, ...(custom.length > 0 ? { custom } : {}) });
  }
  return { ok: true, answers };
}

/* -------------------------------------------------------------------------- */
/* Lists, ids and numbers                                                      */
/* -------------------------------------------------------------------------- */

export interface ParsedList {
  values: string[];
  overCount: boolean;
  overChars: boolean;
}

/** Split comma / newline / semicolon separated text into trimmed unique values. */
export function parseList(text: string, maxCount: number, maxChars: number): ParsedList {
  const values: string[] = [];
  let overChars = false;
  for (const part of text.split(/[\n,;]+/u)) {
    const value = part.trim();
    if (value.length === 0 || values.includes(value)) continue;
    if (Array.from(value).length > maxChars) overChars = true;
    values.push(value);
  }
  return { values, overCount: values.length > maxCount, overChars };
}

export function joinList(values: readonly string[]): string {
  return values.join(', ');
}

/** Add or remove one id, keeping the list sorted and unique. */
export function toggleId(ids: readonly string[], id: string): string[] {
  const next = ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id];
  return [...new Set(next)].sort();
}

export const MOSS_KEY_REF = 'MOSS_LIVE_API_KEY';
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function isValidCredentialRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 128 && CREDENTIAL_REF.test(ref);
}

export function parsePort(text: string): number | null {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
  return value;
}

export function parseFiniteNumber(text: string): number | null {
  if (text.trim().length === 0) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

export function parseSampleRate(text: string): 16000 | 24000 | 48000 | null {
  const value = Number(text);
  return value === 16000 || value === 24000 || value === 48000 ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Voice preview (settings page)                                               */
/* -------------------------------------------------------------------------- */

/** Default preview sentence; mirrors `DEFAULT_VOICE_PREVIEW_TEXT` in src/rpc.ts. */
export const VOICE_PREVIEW_DEFAULT_TEXT = '你好，我是你的语音助理，很高兴认识你！';
/** Maximum preview text length in characters (code points), mirrored Host-side. */
export const VOICE_PREVIEW_MAX_CHARS = 100;

/** Clip preview text to at most `max` characters (code points) as the user types. */
export function clampPreviewText(text: string, max: number = VOICE_PREVIEW_MAX_CHARS): string {
  if (typeof text !== 'string') return '';
  return Array.from(text).slice(0, max).join('');
}

/**
 * Trim and validate the preview text: 1..100 characters (code points).
 * Returns the trimmed text, or null when it is empty/too long (the button is
 * then disabled and the Host would reject it as `bad-request` anyway).
 */
export function normalizePreviewText(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const length = Array.from(text).length;
  if (length === 0 || length > VOICE_PREVIEW_MAX_CHARS) return null;
  return text;
}

export type DecodedVoicePreviewAudio =
  | { ok: true; buffer: ArrayBuffer; byteLength: number }
  | { ok: false; code: 'invalid-audio' };

const PREVIEW_B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PREVIEW_B64_VALUES: Readonly<Record<string, number>> = (() => {
  const table: Record<string, number> = {};
  for (let index = 0; index < PREVIEW_B64_ALPHABET.length; index += 1) {
    table[PREVIEW_B64_ALPHABET.charAt(index)] = index;
  }
  return table;
})();

/**
 * Decode the base64 audio returned by `voices.preview` into a fresh
 * `ArrayBuffer` ready for `AudioContext.decodeAudioData`. Whitespace is
 * tolerated; anything that is not canonical base64 (or decodes to zero bytes)
 * yields `{ok:false, code:'invalid-audio'}` instead of throwing. Pure: no DOM,
 * no `atob`, no Buffer — it runs unchanged in the browser bundle and in Node.
 */
export function decodeBase64Audio(audioBase64: unknown): DecodedVoicePreviewAudio {
  if (typeof audioBase64 !== 'string') return { ok: false, code: 'invalid-audio' };
  const compact = audioBase64.replace(/\s+/gu, '');
  if (compact.length === 0) return { ok: false, code: 'invalid-audio' };
  const paddingMatch = /=+$/u.exec(compact);
  const padding = paddingMatch === null ? '' : paddingMatch[0];
  if (padding.length > 2) return { ok: false, code: 'invalid-audio' };
  const body = padding.length > 0 ? compact.slice(0, compact.length - padding.length) : compact;
  if (body.length === 0 || body.length % 4 === 1) return { ok: false, code: 'invalid-audio' };
  if (padding.length > 0 && (body.length + padding.length) % 4 !== 0) return { ok: false, code: 'invalid-audio' };
  if (!/^[A-Za-z0-9+/]+$/u.test(body)) return { ok: false, code: 'invalid-audio' };
  const byteLength = Math.floor((body.length * 6) / 8);
  if (byteLength === 0) return { ok: false, code: 'invalid-audio' };
  const buffer = new ArrayBuffer(byteLength);
  const out = new Uint8Array(buffer);
  let accumulator = 0;
  let bits = 0;
  let written = 0;
  for (let index = 0; index < body.length; index += 1) {
    const value = PREVIEW_B64_VALUES[body.charAt(index)];
    if (value === undefined) return { ok: false, code: 'invalid-audio' };
    accumulator = ((accumulator << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (accumulator >> bits) & 0xff;
      written += 1;
    }
  }
  if (written !== byteLength) return { ok: false, code: 'invalid-audio' };
  return { ok: true, buffer, byteLength };
}

/**
 * Locale keys for the stable preview error codes. Host codes arrive prefixed
 * (`moss-concertante/invalid-moss-key`); client-side playback failures use their
 * own short codes (`invalid-audio`, `unsupported`, `playback-failed`).
 */
export const PREVIEW_ERROR_MESSAGE_KEYS: Readonly<Partial<Record<string, DictKey>>> = {
  'invalid-moss-key': 'settings.profile.voicePreviewError.invalidKey',
  'missing-moss-key': 'settings.profile.voicePreviewError.missingKey',
  'voice-unavailable': 'settings.profile.voicePreviewError.voiceUnavailable',
  'tts-failed': 'settings.profile.voicePreviewError.ttsFailed',
  timeout: 'settings.profile.voicePreviewError.timeout',
  cancelled: 'settings.profile.voicePreviewError.cancelled',
  unsupported: 'settings.profile.voicePreviewError.unsupported',
  'invalid-audio': 'settings.profile.voicePreviewError.invalidAudio',
  'playback-failed': 'settings.profile.voicePreviewError.playbackFailed',
};

/** Locale key for a known preview error code (prefix stripped), or null when unknown. */
export function previewErrorMessageKey(code: unknown): DictKey | null {
  if (typeof code !== 'string' || code.length === 0) return null;
  const normalized = code.startsWith('moss-concertante/') ? code.slice('moss-concertante/'.length) : code;
  if (!Object.prototype.hasOwnProperty.call(PREVIEW_ERROR_MESSAGE_KEYS, normalized)) return null;
  return PREVIEW_ERROR_MESSAGE_KEYS[normalized] ?? null;
}

/**
 * Localized one-line error for a failed preview. Known codes map to fixed
 * friendly copy; unknown codes fall back to the generic template carrying the
 * (already Host-scrubbed) message. `{message}` is always passed, templates
 * that do not use it simply ignore it.
 */
export function previewErrorText(code: unknown, message: string | undefined, t: Translate): string {
  const detail = typeof message === 'string' && message.trim().length > 0
    ? message.trim()
    : (typeof code === 'string' && code.length > 0 ? code : 'unknown');
  const key = previewErrorMessageKey(code);
  if (key !== null) return t(key, { message: detail });
  return t('settings.profile.voicePreviewError.generic', { message: detail });
}

/* -------------------------------------------------------------------------- */
/* Voice dropdown labels                                                       */
/* -------------------------------------------------------------------------- */

/** One row of `voices.list` as far as the label logic cares (`name` may be missing). */
export interface VoiceLabelOption {
  id: string;
  name?: string | null;
}

export type VoiceOptionKind = 'default' | 'listed' | 'pending' | 'custom';

export interface VoiceOptionLabel {
  /** `default`: no voice selected; `listed`: found in the loaded list; `pending`: not loaded yet; `custom`: not in a loaded list. */
  kind: VoiceOptionKind;
  /** Text of the dropdown row. Never a bare full voice id. */
  text: string;
}

/**
 * Label of one voice dropdown row, derived only from the row's id, the loaded
 * list and whether that list was ever loaded:
 *  - empty id -> the official default voice;
 *  - id found in the list -> its `name`; a missing, blank or id-identical name
 *    falls back to the short id (the Host mirrors a nameless upstream voice as
 *    `name === id`, which would otherwise put the bare UUID back on screen);
 *  - id not in the list while the list was never loaded (first load pending or
 *    failed) -> a placeholder telling the owner to load the list;
 *  - id not in a loaded list -> "custom voice (short id)".
 */
export function voiceOptionLabel(
  voiceId: string,
  voices: readonly VoiceLabelOption[],
  loaded: boolean,
  t: Translate,
): VoiceOptionLabel {
  const id = typeof voiceId === 'string' ? voiceId : '';
  if (id.length === 0) return { kind: 'default', text: t('settings.profile.voiceDefault') };
  const match = voices.find((option) => option !== null && typeof option === 'object' && option.id === id);
  if (match !== undefined) {
    const name = typeof match.name === 'string' ? match.name.trim() : '';
    return { kind: 'listed', text: name.length > 0 && name !== id ? name : shortId(id) };
  }
  if (!loaded) return { kind: 'pending', text: t('settings.profile.voicePending') };
  return { kind: 'custom', text: t('settings.profile.voiceCustom', { id: shortId(id) }) };
}

/* -------------------------------------------------------------------------- */
/* Profile validation                                                          */
/* -------------------------------------------------------------------------- */

export type ProfileField =
  | 'personaName'
  | 'aliases'
  | 'personaPrompt'
  | 'replyRules'
  | 'scenarioDescription'
  | 'replyLanguage'
  | 'voiceId'
  | 'stableUserId'
  | 'speechRate'
  | 'volumeDb'
  | 'deliveryLeadMs'
  | 'idleTimeoutS';

/** The three live-call media parameters (`null` = follow the service default). */
export type MediaParamKey = 'speechRate' | 'volumeDb' | 'deliveryLeadMs';

export type ProfileIssue =
  | { field: ProfileField; code: 'too-long'; max: number }
  | { field: 'aliases'; code: 'too-many' | 'alias-too-long'; max: number }
  | { field: 'idleTimeoutS' | MediaParamKey; code: 'range'; min: number; max: number };

function charCount(text: string): number {
  return Array.from(text).length;
}

/**
 * Client-side mirror of the editable VoiceProfile limits. The Host still
 * validates everything on save; these checks only give immediate feedback.
 * A media parameter that is `null` (follow the service default) is never
 * reported, and a range the Host did not provide cannot be validated.
 */
export function profileIssues(profile: VoiceProfile, limits: ProfileLimits): ProfileIssue[] {
  const issues: ProfileIssue[] = [];
  const text = (field: ProfileField, value: string, max: number): void => {
    if (charCount(value) > max) issues.push({ field, code: 'too-long', max });
  };
  text('personaName', profile.personaName, limits.personaNameMaxChars);
  text('personaPrompt', profile.personaPrompt, limits.personaPromptMaxChars);
  text('replyRules', profile.replyRules, limits.replyRulesMaxChars);
  text('scenarioDescription', profile.scenarioDescription, limits.scenarioDescriptionMaxChars);
  text('replyLanguage', profile.replyLanguage, limits.replyLanguageMaxChars);
  text('voiceId', profile.voiceId, limits.voiceIdMaxChars);
  text('stableUserId', profile.stableUserId, limits.stableUserIdMaxChars);
  if (profile.aliases.length > limits.aliasMaxCount) {
    issues.push({ field: 'aliases', code: 'too-many', max: limits.aliasMaxCount });
  }
  if (profile.aliases.some((alias) => charCount(alias) > limits.aliasMaxChars)) {
    issues.push({ field: 'aliases', code: 'alias-too-long', max: limits.aliasMaxChars });
  }
  const idle = profile.idleTimeoutS;
  if (!Number.isFinite(idle) || idle < limits.idleTimeoutS.min || idle > limits.idleTimeoutS.max) {
    issues.push({ field: 'idleTimeoutS', code: 'range', min: limits.idleTimeoutS.min, max: limits.idleTimeoutS.max });
  }
  for (const key of MEDIA_PARAM_KEYS) {
    const value = profile[key];
    const range = profileRange(limits[key]);
    if (value === null || range === null) continue;
    if (!Number.isFinite(value) || value < range.min || value > range.max) {
      issues.push({ field: key, code: 'range', min: range.min, max: range.max });
    }
  }
  return issues;
}

/* -------------------------------------------------------------------------- */
/* Live-call media parameters (speech rate / volume / audio lead)              */
/* -------------------------------------------------------------------------- */

export const MEDIA_PARAM_KEYS: readonly MediaParamKey[] = ['speechRate', 'volumeDb', 'deliveryLeadMs'];

/**
 * Read one `{ min, max, step?, default? }` range from an untrusted
 * `profileLimits` entry. Returns null when the range is missing or malformed:
 * the UI never hard-codes a range, so an unknown range means "not editable".
 */
export function profileRange(raw: unknown): ProfileRange | null {
  if (!isRecord(raw)) return null;
  const { min, max, step, default: fallback } = raw;
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || min > max) return null;
  const range: ProfileRange = { min, max };
  if (typeof step === 'number' && Number.isFinite(step) && step > 0) range.step = step;
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= min && fallback <= max) range.default = fallback;
  return range;
}

/** The Host-reported range of one media parameter, or null when it is unknown. */
export function mediaParamRange(limits: unknown, key: MediaParamKey): ProfileRange | null {
  return isRecord(limits) ? profileRange(limits[key]) : null;
}

export function clampToRange(value: number, range: ProfileRange): number {
  return Math.min(range.max, Math.max(range.min, value));
}

/**
 * UI step of one media parameter: the Host-provided `step` when present,
 * otherwise derived from the range (0.05 / 0.1 for speech rate, 1 dB for
 * volume, 50 / 100 ms for the audio lead).
 */
export function mediaParamStep(key: MediaParamKey, range: ProfileRange): number {
  if (range.step !== undefined) return range.step;
  const span = range.max - range.min;
  switch (key) {
    case 'speechRate':
      return span <= 2 ? 0.05 : 0.1;
    case 'volumeDb':
      return 1;
    case 'deliveryLeadMs':
      return span <= 2000 ? 50 : 100;
  }
}

/** Snap a value onto the step grid anchored at `range.min` (float noise removed). */
function snapToStep(value: number, range: ProfileRange, step: number): number {
  const steps = Math.round((clampToRange(value, range) - range.min) / step);
  const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
  return clampToRange(Number((range.min + steps * step).toFixed(decimals)), range);
}

/**
 * Value a control starts from when the owner turns off "follow the service
 * default": the Host-reported default when there is one, otherwise the range
 * midpoint snapped to the step grid.
 */
export function mediaParamSeed(key: MediaParamKey, range: ProfileRange): number {
  if (range.default !== undefined) return range.default;
  return snapToStep((range.min + range.max) / 2, range, mediaParamStep(key, range));
}

/** Display text of one media parameter value (unit included). */
export function formatMediaParam(key: MediaParamKey, value: number): string {
  switch (key) {
    case 'speechRate':
      return value.toFixed(2);
    case 'volumeDb':
      return `${String(Math.round(value * 100) / 100)} dB`;
    case 'deliveryLeadMs':
      return `${String(Math.round(value * 100) / 100)} ms`;
  }
}

/* -------------------------------------------------------------------------- */
/* Defensive snapshot normalization                                            */
/* -------------------------------------------------------------------------- */

function arrayOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Drop malformed caption entries; keep at most the newest 50 in arrival order. */
export function normalizeTranscript(raw: unknown): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const entry of arrayOf<unknown>(raw)) {
    if (!isRecord(entry)) continue;
    if (typeof entry.role !== 'string' || entry.role.length === 0) continue;
    if (typeof entry.text !== 'string' || entry.text.length === 0) continue;
    const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : 0;
    out.push({ role: entry.role.slice(0, 32), text: entry.text.slice(0, 4096), at });
  }
  return out.slice(-50);
}

/**
 * Identity of the newest caption (P3-2). The overlay scroll-follow effect
 * depends on this key instead of `transcript.length`: once the ring buffer is
 * full (50 entries) the length stays constant while new lines still arrive.
 */
export function captionFollowKey(entries: readonly TranscriptEntry[]): string {
  const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
  return last === undefined ? '' : `${last.at}:${last.role}:${last.text}`;
}

function normalizeCredentialCaller(raw: unknown): CredentialCaller {
  if (!isRecord(raw)) return {};
  const caller: CredentialCaller = {};
  for (const key of ['agentId', 'sessionId', 'callId', 'rootCallId'] as const) {
    const value = raw[key];
    if (typeof value === 'string' && value.length > 0) caller[key] = value.slice(0, 200);
  }
  return caller;
}

/** Upper bound on the number of pending credential reminders the client keeps (P3-4). */
export const MAX_PENDING_CREDENTIAL_REQUESTS = 64;

/**
 * Drop malformed "please enter credential" reminders reported by the Host,
 * de-duplicate by requestId and by ref (newest reminder per ref wins) and
 * bound the list to MAX_PENDING_CREDENTIAL_REQUESTS entries (P3-4).
 */
export function normalizeCredentialRequests(raw: unknown): CredentialRequestNotice[] {
  const byRequestId = new Map<string, CredentialRequestNotice>();
  for (const entry of arrayOf<unknown>(raw)) {
    if (!isRecord(entry)) continue;
    if (typeof entry.requestId !== 'string' || entry.requestId.length === 0) continue;
    if (typeof entry.ref !== 'string' || entry.ref.length === 0) continue;
    const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0;
    const lastRequestedAt = typeof entry.lastRequestedAt === 'number' && Number.isFinite(entry.lastRequestedAt)
      ? entry.lastRequestedAt
      : createdAt;
    byRequestId.set(entry.requestId, {
      requestId: entry.requestId.slice(0, 200),
      ref: entry.ref.slice(0, 128),
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      createdAt,
      lastRequestedAt,
      notifyCount: typeof entry.notifyCount === 'number' && Number.isFinite(entry.notifyCount) && entry.notifyCount >= 0
        ? Math.floor(entry.notifyCount)
        : 0,
      caller: normalizeCredentialCaller(entry.caller),
    });
  }
  // One reminder per ref: the most recent request wins; the older duplicate is
  // dropped instead of rendering two cards for the same credential.
  const selected: CredentialRequestNotice[] = [];
  const byRef = new Map<string, number>();
  for (const notice of byRequestId.values()) {
    const index = byRef.get(notice.ref);
    if (index === undefined) {
      byRef.set(notice.ref, selected.length);
      selected.push(notice);
      continue;
    }
    const existing = selected[index];
    if (existing !== undefined && notice.lastRequestedAt >= existing.lastRequestedAt) selected[index] = notice;
  }
  if (selected.length <= MAX_PENDING_CREDENTIAL_REQUESTS) return selected;
  // Keep the newest reminders by lastRequestedAt while preserving the original
  // relative order of the survivors.
  const ranked = selected
    .map((notice, index) => ({ notice, index }))
    .sort((left, right) => (right.notice.lastRequestedAt - left.notice.lastRequestedAt) || (left.index - right.index))
    .slice(0, MAX_PENDING_CREDENTIAL_REQUESTS);
  ranked.sort((left, right) => left.index - right.index);
  return ranked.map((entry) => entry.notice);
}

/* -------------------------------------------------------------------------- */
/* Settings defaults (used when the Host snapshot omits/mangles fields)        */
/* -------------------------------------------------------------------------- */

export const DEFAULT_CLIENT_PROFILE: VoiceProfile = {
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
};

export const DEFAULT_CLIENT_SETTINGS = {
  allowedSessionIds: [] as string[],
  profile: DEFAULT_CLIENT_PROFILE,
  gateway: { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] as string[] },
  summarizer: null as { provider: string; model: string } | null,
  timelineReceipts: true,
  credentials: {} as Record<string, { allowBackendModelRead: boolean }>,
};

function boundedString(value: unknown, maxChars: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, maxChars) : null;
}

function stringArray(value: unknown, maxItems: number, maxChars: number): string[] {
  const out: string[] = [];
  for (const entry of arrayOf<unknown>(value)) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    out.push(entry.slice(0, maxChars));
    if (out.length >= maxItems) break;
  }
  return out;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * One nullable media parameter: `null` (follow the service default) is kept as
 * is, a finite number is clamped into the Host-reported range, and anything
 * else - a non-number, or a number whose range the Host did not report, so it
 * cannot be verified - falls back to `null`.
 */
function optionalParam(value: unknown, range: ProfileRange | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (range === null) return null;
  return clampToRange(value, range);
}

/**
 * Defensive VoiceProfile. The legacy linear `volume` (0..1) field is never
 * read and never back-filled: the Host drops it too (`volumeDb` stays null).
 */
export function normalizeProfile(raw: unknown, limits?: unknown): VoiceProfile {
  const base = { ...DEFAULT_CLIENT_PROFILE, aliases: [] as string[] };
  if (!isRecord(raw)) return base;
  const scenarioPreset: VoiceProfile['scenarioPreset'] =
    raw.scenarioPreset === 'normal' || raw.scenarioPreset === 'eager' || raw.scenarioPreset === 'cautious'
      ? raw.scenarioPreset
      : base.scenarioPreset;
  const wakePolicy: VoiceProfile['wakePolicy'] = raw.wakePolicy === 'none' ? 'none' : raw.wakePolicy === 'speech' ? 'speech' : base.wakePolicy;
  const outputSampleRate: VoiceProfile['outputSampleRate'] =
    raw.outputSampleRate === 16000 || raw.outputSampleRate === 24000 || raw.outputSampleRate === 48000
      ? raw.outputSampleRate
      : base.outputSampleRate;
  return {
    personaName: typeof raw.personaName === 'string' ? raw.personaName.slice(0, 1024) : base.personaName,
    aliases: stringArray(raw.aliases, 256, 256),
    personaPrompt: typeof raw.personaPrompt === 'string' ? raw.personaPrompt.slice(0, 32000) : base.personaPrompt,
    replyRules: typeof raw.replyRules === 'string' ? raw.replyRules.slice(0, 32000) : base.replyRules,
    scenarioPreset,
    scenarioDescription: typeof raw.scenarioDescription === 'string' ? raw.scenarioDescription.slice(0, 16000) : base.scenarioDescription,
    replyLanguage: typeof raw.replyLanguage === 'string' ? raw.replyLanguage.slice(0, 128) : base.replyLanguage,
    voiceId: typeof raw.voiceId === 'string' ? raw.voiceId.slice(0, 512) : base.voiceId,
    speechRate: optionalParam(raw.speechRate, mediaParamRange(limits, 'speechRate')),
    volumeDb: optionalParam(raw.volumeDb, mediaParamRange(limits, 'volumeDb')),
    idleTimeoutS: finiteNumber(raw.idleTimeoutS, base.idleTimeoutS),
    wakePolicy,
    outputSampleRate,
    deliveryLeadMs: optionalParam(raw.deliveryLeadMs, mediaParamRange(limits, 'deliveryLeadMs')),
    memoryScope: 'user',
    stableUserId: typeof raw.stableUserId === 'string' ? raw.stableUserId.slice(0, 512) : base.stableUserId,
  };
}

/**
 * Minimal defensive structure for `state.settings`: every field the overlay
 * or settings UI reads has a sane default even when the Host payload is
 * sparse or malformed (P1-1). `limits` is the Host-reported `profileLimits`
 * when the payload carries it; without it the three media parameters fall
 * back to `null` (follow the service default).
 */
export function normalizeSettings(raw: unknown, topSummarizerCloudConsent = false, limits?: unknown): VoiceState['settings'] {
  const source = isRecord(raw) ? raw : {};
  const profile = normalizeProfile(source.profile, limits);
  const gatewayRaw = isRecord(source.gateway) ? source.gateway : {};
  const port = typeof gatewayRaw.port === 'number' && Number.isInteger(gatewayRaw.port) && gatewayRaw.port >= 1 && gatewayRaw.port <= 65535
    ? gatewayRaw.port
    : DEFAULT_CLIENT_SETTINGS.gateway.port;
  const gateway = {
    port,
    tailscaleEnabled: gatewayRaw.tailscaleEnabled === true,
    tailscaleAddress: typeof gatewayRaw.tailscaleAddress === 'string' ? gatewayRaw.tailscaleAddress.slice(0, 256) : '',
    sourceAllowlist: stringArray(gatewayRaw.sourceAllowlist, 256, 128),
  };
  const summarizerRaw = source.summarizer;
  const summarizer = isRecord(summarizerRaw) && typeof summarizerRaw.provider === 'string' && typeof summarizerRaw.model === 'string'
    ? { provider: summarizerRaw.provider.slice(0, 128), model: summarizerRaw.model.slice(0, 128) }
    : null;
  const credentials: Record<string, { allowBackendModelRead: boolean }> = {};
  if (isRecord(source.credentials)) {
    for (const [ref, value] of Object.entries(source.credentials)) {
      if (typeof ref !== 'string' || ref.length === 0 || ref.length > 128) continue;
      if (!isRecord(value)) continue;
      credentials[ref] = { allowBackendModelRead: value.allowBackendModelRead === true };
    }
  }
  const consent = typeof source.summarizerCloudConsent === 'boolean' ? source.summarizerCloudConsent : topSummarizerCloudConsent;
  return {
    allowedSessionIds: stringArray(source.allowedSessionIds, 256, 200),
    profile,
    gateway,
    summarizer,
    timelineReceipts: typeof source.timelineReceipts === 'boolean' ? source.timelineReceipts : true,
    credentials,
    summarizerCloudConsent: consent === true,
    currentTarget: typeof source.currentTarget === 'string' && source.currentTarget.length > 0 ? source.currentTarget : null,
  };
}

function normalizeQuestion(raw: unknown): AskQuestion | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 200) return null;
  if (typeof raw.question !== 'string') return null;
  const question: AskQuestion = { id: raw.id, question: raw.question.slice(0, 4000) };
  if (typeof raw.header === 'string') question.header = raw.header.slice(0, 400);
  if (typeof raw.detail === 'string') question.detail = raw.detail.slice(0, 4000);
  if (raw.multiSelect === true) question.multiSelect = true;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) return null;
    const options: AskOption[] = [];
    for (const option of raw.options) {
      if (!isRecord(option) || typeof option.label !== 'string' || option.label.length === 0) continue;
      options.push(
        typeof option.description === 'string' && option.description.length > 0
          ? { label: option.label.slice(0, 400), description: option.description.slice(0, 2000) }
          : { label: option.label.slice(0, 400) },
      );
    }
    question.options = options;
  }
  return question;
}

/**
 * Validate one pending interaction recursively (P1-1): required identity
 * fields, an object payload, a questions array whose entries are themselves
 * validated, a boolean forwardedToMoss flag and a finite createdAt. Malformed
 * entries are dropped instead of being handed to the overlay.
 */
export function normalizeInteraction(raw: unknown): PendingInteraction | null {
  if (!isRecord(raw)) return null;
  const requestId = boundedString(raw.requestId, 200);
  if (requestId === null) return null;
  if (raw.kind !== 'question' && raw.kind !== 'approval') return null;
  const sessionId = boundedString(raw.sessionId, 200);
  if (sessionId === null) return null;
  if (!isRecord(raw.payload)) return null;
  if (!Array.isArray(raw.questions)) return null;
  if (typeof raw.forwardedToMoss !== 'boolean') return null;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null;
  const questions: AskQuestion[] = [];
  for (const entry of raw.questions) {
    const question = normalizeQuestion(entry);
    if (question !== null) questions.push(question);
  }
  const interaction: PendingInteraction = {
    requestId,
    kind: raw.kind,
    sessionId,
    payload: raw.payload,
    questions,
    forwardedToMoss: raw.forwardedToMoss,
    createdAt: raw.createdAt,
  };
  if (typeof raw.toolName === 'string' && raw.toolName.length > 0) interaction.toolName = raw.toolName.slice(0, 200);
  // Optional normalized intent (intent/plan approvals surfaced as approvals).
  if (isRecord(raw.intent) && (raw.intent.kind === 'approval' || raw.intent.kind === 'plan-review')) {
    const intent: InteractionIntent = { kind: raw.intent.kind };
    if (raw.intent.approve !== undefined) intent.approve = raw.intent.approve;
    if (raw.intent.reject !== undefined) intent.reject = raw.intent.reject;
    if (raw.intent.remember === null || isRecord(raw.intent.remember)) {
      intent.remember = raw.intent.remember === null
        ? null
        : {
            ...(raw.intent.remember.approve !== undefined ? { approve: raw.intent.remember.approve } : {}),
            ...(raw.intent.remember.reject !== undefined ? { reject: raw.intent.remember.reject } : {}),
          };
    }
    if (typeof raw.intent.subject === 'string') intent.subject = raw.intent.subject.slice(0, 4000);
    if (typeof raw.intent.display === 'string') intent.display = raw.intent.display.slice(0, 4000);
    if (typeof raw.intent.valid === 'boolean') intent.valid = raw.intent.valid;
    interaction.intent = intent;
  }
  return interaction;
}

const TASK_STATUS_SET: ReadonlySet<string> = new Set([
  'queued', 'running', 'waiting_user', 'waiting_credential', 'completed', 'failed', 'cancelled', 'ambiguous',
]);

function normalizeProgressEntry(raw: unknown): ProgressView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
  if (typeof raw.text !== 'string') return null;
  if (typeof raw.source !== 'string' || raw.source.length === 0) return null;
  return { at: raw.at, text: raw.text.slice(0, 4000), source: raw.source.slice(0, 64) };
}

/**
 * Validate one task view (P1-1): target, objective, status, createdAt,
 * updatedAt and a progress array are required. Progress entries are validated
 * individually (malformed ones dropped); optional text fields are copied only
 * when they are strings.
 */
export function normalizeTask(raw: unknown): TaskView | null {
  if (!isRecord(raw)) return null;
  const taskId = boundedString(raw.taskId, 200);
  if (taskId === null) return null;
  const delegationId = boundedString(raw.delegationId, 200);
  if (delegationId === null) return null;
  if (!isRecord(raw.target)) return null;
  const targetSessionId = boundedString(raw.target.sessionId, 200);
  if (targetSessionId === null) return null;
  if (typeof raw.target.title !== 'string') return null;
  if (typeof raw.objective !== 'string') return null;
  if (typeof raw.status !== 'string' || !TASK_STATUS_SET.has(raw.status)) return null;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null;
  if (!Array.isArray(raw.progress)) return null;
  const progress: ProgressView[] = [];
  for (const entry of raw.progress) {
    const normalized = normalizeProgressEntry(entry);
    if (normalized !== null) progress.push(normalized);
  }
  const progressTotal = typeof raw.progressTotal === 'number' && Number.isFinite(raw.progressTotal) && raw.progressTotal >= 0
    ? Math.floor(raw.progressTotal)
    : progress.length;
  const task: TaskView = {
    taskId,
    delegationId,
    target: { sessionId: targetSessionId, title: raw.target.title.slice(0, 400) },
    objective: raw.objective.slice(0, 4000),
    status: raw.status,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    progress,
    progressTotal,
  };
  if (typeof raw.result === 'string') task.result = raw.result.slice(0, 4000);
  if (typeof raw.uncertainty === 'string') task.uncertainty = raw.uncertainty.slice(0, 4000);
  if (typeof raw.rpcId === 'string') task.rpcId = raw.rpcId.slice(0, 200);
  if (typeof raw.turn === 'number' && Number.isFinite(raw.turn)) task.turn = Math.floor(raw.turn);
  return task;
}

/**
 * Accept an unknown RPC value as a `state` snapshot, dropping malformed
 * entries instead of trusting the wire. Returns null when the value is not an
 * object at all.
 */
export function normalizeState(raw: unknown): VoiceState | null {
  if (!isRecord(raw)) return null;
  const state = isCallState(raw.state) ? raw.state : 'idle';
  const call = isRecord(raw.call) ? raw.call : {};
  const topConsent = raw.summarizerCloudConsent === true;
  const pendingInteractions: PendingInteraction[] = [];
  for (const entry of arrayOf<unknown>(raw.pendingInteractions)) {
    const normalized = normalizeInteraction(entry);
    if (normalized !== null) pendingInteractions.push(normalized);
  }
  const tasks: TaskView[] = [];
  for (const entry of arrayOf<unknown>(raw.tasks)) {
    const normalized = normalizeTask(entry);
    if (normalized !== null) tasks.push(normalized);
  }
  const targetSessionIds: string[] = [];
  for (const entry of arrayOf<unknown>(call.targetSessionIds)) {
    if (typeof entry === 'string' && entry.length > 0) targetSessionIds.push(entry);
  }
  return {
    state,
    call: {
      callId: typeof call.callId === 'string' ? call.callId : null,
      state: isCallState(call.state) ? call.state : state,
      sessionId: typeof call.sessionId === 'string' ? call.sessionId : null,
      targetSessionId: typeof call.targetSessionId === 'string' ? call.targetSessionId : null,
      muted: call.muted === true,
      startedAt: typeof call.startedAt === 'number' && Number.isFinite(call.startedAt) ? call.startedAt : null,
      lastError: isRecord(call.lastError) && typeof call.lastError.message === 'string'
        ? { ...(typeof call.lastError.code === 'string' ? { code: call.lastError.code } : {}), message: call.lastError.message }
        : null,
      targetSessionIds,
    },
    targetSessionId: typeof raw.targetSessionId === 'string' ? raw.targetSessionId : null,
    target: isRecord(raw.target) && typeof raw.target.sessionId === 'string' && typeof raw.target.title === 'string'
      ? { sessionId: raw.target.sessionId, title: raw.target.title }
      : null,
    muted: raw.muted === true,
    settings: normalizeSettings(raw.settings, topConsent, raw.profileLimits),
    summarizerCloudConsent: topConsent,
    pendingInteractions,
    pendingCredentialRequests: normalizeCredentialRequests(raw.pendingCredentialRequests),
    tasks,
    recentTranscript: normalizeTranscript(raw.recentTranscript),
    lastError: isRecord(raw.lastError) && typeof raw.lastError.message === 'string'
      ? { ...(typeof raw.lastError.code === 'string' ? { code: raw.lastError.code } : {}), message: raw.lastError.message.slice(0, 1000) }
      : null,
    toolRegistryAvailable: raw.toolRegistryAvailable === true,
    toolRegistryError: typeof raw.toolRegistryError === 'string' ? raw.toolRegistryError : null,
    version: typeof raw.version === 'string' ? raw.version : '',
  };
}
