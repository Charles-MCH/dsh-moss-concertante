/**
 * Unit tests for the pure client logic (`client/pure.ts`).
 *
 * Run with: `node --test client/__tests__/pure.test.mjs`
 * (Node's type stripping loads the TypeScript source directly; no build step.)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  approvalFacts,
  buildAnswers,
  captionFollowKey,
  callStateMeta,
  clampToRange,
  clipText,
  clampPreviewText,
  COLLAPSED_STORAGE_KEYS,
  createCustomAnswerHandler,
  decodeBase64Audio,
  emptyDraft,
  formatDuration,
  formatMediaParam,
  isValidCredentialRef,
  LAST_ERROR_MESSAGE_KEYS,
  lastErrorMessageKey,
  MAX_PENDING_CREDENTIAL_REQUESTS,
  mediaParamRange,
  mediaParamSeed,
  mediaParamStep,
  normalizeCollapsed,
  normalizeCredentialRequests,
  normalizeLastError,
  normalizePreviewText,
  normalizeProfile,
  normalizeSettings,
  normalizeState,
  normalizeTranscript,
  oneLine,
  parseList,
  parsePort,
  parseSampleRate,
  PREVIEW_ERROR_MESSAGE_KEYS,
  previewErrorMessageKey,
  previewErrorText,
  profileIssues,
  profileRange,
  setCustom,
  sortTasks,
  summarizeTasks,
  summarizeWhitelist,
  summarizeJson,
  toggleId,
  toggleOption,
  voiceOptionLabel,
  VOICE_PREVIEW_DEFAULT_TEXT,
  VOICE_PREVIEW_MAX_CHARS,
} from '../pure.ts';

const LIMITS = {
  speechRate: { min: 0.5, max: 1.5, default: 1 },
  volumeDb: { min: -20, max: 16, default: 0 },
  idleTimeoutS: { min: 5, max: 600 },
  deliveryLeadMs: { min: 300, max: 10000, default: 2000 },
  personaNameMaxChars: 64,
  aliasMaxCount: 32,
  aliasMaxChars: 64,
  personaPromptMaxChars: 8000,
  replyRulesMaxChars: 8000,
  scenarioDescriptionMaxChars: 4000,
  replyLanguageMaxChars: 32,
  voiceIdMaxChars: 128,
  stableUserIdMaxChars: 128,
};

const PROFILE = {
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

test('call state metadata distinguishes live and busy states', () => {
  assert.equal(callStateMeta('idle').live, false);
  assert.equal(callStateMeta('attached').live, true);
  assert.equal(callStateMeta('attached').busy, false);
  assert.equal(callStateMeta('connecting').busy, true);
  assert.equal(callStateMeta('reconnecting').busy, true);
  assert.equal(callStateMeta('error').tone, 'danger');
});

test('formatDuration renders minutes and hours', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65_000), '1:05');
  assert.equal(formatDuration(3_661_000), '1:01:01');
  assert.equal(formatDuration(-5), '0:00');
});

test('clipText and summarizeJson cap long values', () => {
  assert.equal(clipText('abcdef', 3), 'abc…');
  assert.equal(clipText('abc', 5), 'abc');
  assert.equal(oneLine('{\n  "a": 1\n}', 20), '{ "a": 1 }');
  assert.equal(oneLine('a\n\nb   c', 3), 'a b…');
  assert.equal(summarizeJson({ a: 1 }), '{\n  "a": 1\n}');
  const long = summarizeJson({ text: 'x'.repeat(100) }, 20);
  assert.equal(Array.from(long).length, 21);
  assert.ok(long.endsWith('…'));
  const circular = { self: null };
  circular.self = circular;
  assert.equal(typeof summarizeJson(circular), 'string');
});

test('sortTasks puts active tasks first, then the most recent', () => {
  const tasks = [
    { taskId: 'done-old', status: 'completed', updatedAt: 1 },
    { taskId: 'running-old', status: 'running', updatedAt: 2 },
    { taskId: 'waiting', status: 'waiting_user', updatedAt: 3 },
    { taskId: 'running-new', status: 'running', updatedAt: 4 },
  ];
  assert.deepEqual(sortTasks(tasks).map((task) => task.taskId), ['running-new', 'waiting', 'running-old', 'done-old']);
});

test('normalizeCollapsed defaults to collapsed and only accepts explicit values', () => {
  assert.equal(normalizeCollapsed(undefined), true);
  assert.equal(normalizeCollapsed(null), true);
  assert.equal(normalizeCollapsed(''), true);
  assert.equal(normalizeCollapsed('maybe'), true);
  assert.equal(normalizeCollapsed(0), true);
  assert.equal(normalizeCollapsed(' TRUE '), true);
  assert.equal(normalizeCollapsed('1'), true);
  assert.equal(normalizeCollapsed(true), true);
  assert.equal(normalizeCollapsed('false'), false);
  assert.equal(normalizeCollapsed(' FALSE '), false);
  assert.equal(normalizeCollapsed('0'), false);
  assert.equal(normalizeCollapsed(false), false);
  assert.equal(normalizeCollapsed('maybe', false), false);
  assert.equal(normalizeCollapsed('true', false), true);
  assert.equal(COLLAPSED_STORAGE_KEYS.sessions, 'mlg.ui.sessionsCollapsed');
  assert.equal(COLLAPSED_STORAGE_KEYS.tasks, 'mlg.ui.tasksCollapsed');
});

test('summarizeTasks counts all tasks and the active ones', () => {
  assert.deepEqual(summarizeTasks([]), { total: 0, active: 0 });
  const tasks = [
    { status: 'running' },
    { status: 'waiting_user' },
    { status: 'waiting_credential' },
    { status: 'queued' },
    { status: 'completed' },
    { status: 'failed' },
    { status: 'cancelled' },
    { status: 'ambiguous' },
  ];
  assert.deepEqual(summarizeTasks(tasks), { total: 8, active: 4 });
});

test('summarizeWhitelist reports selected ids against all available sessions', () => {
  assert.deepEqual(summarizeWhitelist([], []), { selected: 0, total: 0 });
  const available = [{ sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }];
  assert.deepEqual(summarizeWhitelist(available, ['s1', 's2']), { selected: 2, total: 3 });
  assert.deepEqual(summarizeWhitelist(available, []), { selected: 0, total: 3 });
});

test('toggleOption keeps one label for single choice and toggles for multi', () => {
  const single = { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] };
  const multi = { id: 'q2', question: 'Pick many', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] };
  let draft = toggleOption(emptyDraft(), single, 'A');
  draft = toggleOption(draft, single, 'B');
  assert.deepEqual(draft.selected.q1, ['B']);
  draft = toggleOption(draft, single, 'B');
  assert.deepEqual(draft.selected.q1, []);
  draft = toggleOption(emptyDraft(), multi, 'A');
  draft = toggleOption(draft, multi, 'B');
  draft = toggleOption(draft, multi, 'A');
  assert.deepEqual(draft.selected.q2, ['B']);
});

test('createCustomAnswerHandler captures the textarea value before React nulls currentTarget', () => {
  const updaters = [];
  const handler = createCustomAnswerHandler('q1', (updater) => updaters.push(updater));
  const event = { currentTarget: { value: 'typed answer' } };
  handler(event);
  event.currentTarget = null; // React does this right after the handler returns
  assert.equal(updaters.length, 1);
  let draft;
  assert.doesNotThrow(() => {
    draft = updaters[0](emptyDraft());
  });
  assert.equal(draft.custom.q1, 'typed answer');
  assert.doesNotThrow(() => updaters[0](emptyDraft()), 'the updater stays safe when run again later');

  // A later event captures its own value independently.
  const second = { currentTarget: { value: 'next answer' } };
  handler(second);
  second.currentTarget = null;
  draft = updaters[1](draft);
  assert.equal(draft.custom.q1, 'next answer');
  assert.equal(updaters[0](emptyDraft()).custom.q1, 'typed answer', 'an earlier updater keeps its own captured text');

  // A null target at call time is a safe no-op.
  const ignored = [];
  const nullHandler = createCustomAnswerHandler('q1', (updater) => ignored.push(updater));
  assert.doesNotThrow(() => nullHandler({ currentTarget: null }));
  assert.equal(ignored.length, 0);
});

test('buildAnswers mirrors the Host question schema', () => {
  const questions = [
    { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: 'Free text' },
  ];
  assert.deepEqual(buildAnswers(questions, emptyDraft()), { ok: false, questionId: 'q1', code: 'empty' });

  let draft = toggleOption(emptyDraft(), questions[0], 'A');
  draft = setCustom(draft, 'q2', '  hello  ');
  assert.deepEqual(buildAnswers(questions, draft), {
    ok: true,
    answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: [], custom: 'hello' }],
  });

  const singleSelect = [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }];
  const tooMany = { selected: { q1: ['A', 'B'] }, custom: {} };
  assert.deepEqual(buildAnswers(singleSelect, tooMany), { ok: false, questionId: 'q1', code: 'single-select' });

  const unknown = { selected: { q1: ['Z'] }, custom: {} };
  assert.deepEqual(buildAnswers(singleSelect, unknown), { ok: false, questionId: 'q1', code: 'invalid-option' });

  const noOptions = [{ id: 'q1', question: 'Free text' }];
  assert.deepEqual(buildAnswers(noOptions, { selected: { q1: ['A'] }, custom: {} }), {
    ok: false,
    questionId: 'q1',
    code: 'invalid-option',
  });
});

test('approvalFacts reads the original request object', () => {
  const facts = approvalFacts({
    requestId: 'a_1',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'run_command',
    payload: { toolName: 'run_command', callId: 'c1', reason: 'needs write', displayReason: { command: 'ls' } },
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.equal(facts.toolName, 'run_command');
  assert.equal(facts.callId, 'c1');
  assert.equal(facts.reason, 'needs write');
  assert.ok(facts.displayReason.includes('"command"'));
  assert.ok(facts.raw.includes('"callId"'));

  const bare = approvalFacts({
    requestId: 'a_2',
    kind: 'approval',
    sessionId: 's1',
    payload: null,
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  });
  assert.equal(bare.toolName, null);
  assert.equal(bare.displayReason, null);
  assert.equal(bare.toolArguments, null);
});

test('approvalFacts renders Host-provided tool arguments only when present', () => {
  const base = {
    requestId: 'a_3',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'run_command',
    questions: [],
    forwardedToMoss: false,
    createdAt: 1,
  };
  const withArgs = approvalFacts({
    ...base,
    payload: { toolName: 'run_command', callId: 'c3', toolArguments: { command: 'npm test', cwd: '/repo' } },
  });
  assert.ok(withArgs.toolArguments.includes('"command": "npm test"'));
  assert.ok(withArgs.raw.includes('toolArguments'));

  const stringArgs = approvalFacts({ ...base, payload: { toolName: 'run_command', toolArguments: '{"command":"ls"}' } });
  assert.equal(stringArgs.toolArguments, '{\n  "command": "ls"\n}');

  const plainText = approvalFacts({ ...base, payload: { toolName: 'run_command', toolArguments: 'not json' } });
  assert.equal(plainText.toolArguments, 'not json');

  for (const payload of [{ toolName: 'run_command', callId: 'c3' }, { toolName: 'run_command', toolArguments: null }, { toolName: 'run_command', toolArguments: '   ' }, null]) {
    assert.equal(approvalFacts({ ...base, payload }).toolArguments, null);
  }
});

test('list, id and number helpers', () => {
  assert.deepEqual(parseList('a, b\nc;a', 10, 10), { values: ['a', 'b', 'c'], overCount: false, overChars: false });
  assert.equal(parseList('a,b,c', 2, 10).overCount, true);
  assert.equal(parseList('abcdef', 10, 3).overChars, true);
  assert.deepEqual(toggleId(['b', 'a'], 'c'), ['a', 'b', 'c']);
  assert.deepEqual(toggleId(['b', 'a', 'c'], 'b'), ['a', 'c']);
  assert.equal(parsePort('17862'), 17862);
  assert.equal(parsePort('0'), null);
  assert.equal(parsePort('70000'), null);
  assert.equal(parsePort('abc'), null);
  assert.equal(parseSampleRate('24000'), 24000);
  assert.equal(parseSampleRate('22050'), null);
  assert.equal(isValidCredentialRef('SITE_PASSWORD'), true);
  assert.equal(isValidCredentialRef('1bad'), false);
  assert.equal(isValidCredentialRef('bad-ref'), false);
});

test('profileIssues reports the editable limits', () => {
  assert.deepEqual(profileIssues(PROFILE, LIMITS), []);
  const issues = profileIssues(
    { ...PROFILE, personaName: 'x'.repeat(65), aliases: ['a', 'b'.repeat(65)], idleTimeoutS: 1 },
    LIMITS,
  );
  assert.deepEqual(issues, [
    { field: 'personaName', code: 'too-long', max: 64 },
    { field: 'aliases', code: 'alias-too-long', max: 64 },
    { field: 'idleTimeoutS', code: 'range', min: 5, max: 600 },
  ]);
  assert.deepEqual(profileIssues({ ...PROFILE, aliases: ['a', 'b', 'c'] }, { ...LIMITS, aliasMaxCount: 2 }), [
    { field: 'aliases', code: 'too-many', max: 2 },
  ]);
  // Media parameters: null (follow the service default) is never reported;
  // an explicit value outside the Host-reported closed interval is.
  assert.deepEqual(profileIssues({ ...PROFILE, speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800 }, LIMITS), []);
  assert.deepEqual(profileIssues({ ...PROFILE, speechRate: 0.5, volumeDb: 16, deliveryLeadMs: 10000 }, LIMITS), [], 'the interval edges are valid');
  assert.deepEqual(profileIssues({ ...PROFILE, speechRate: 2, volumeDb: -40, deliveryLeadMs: 50 }, LIMITS), [
    { field: 'speechRate', code: 'range', min: 0.5, max: 1.5 },
    { field: 'volumeDb', code: 'range', min: -20, max: 16 },
    { field: 'deliveryLeadMs', code: 'range', min: 300, max: 10000 },
  ]);
  assert.deepEqual(profileIssues({ ...PROFILE, deliveryLeadMs: Number.NaN }, LIMITS), [
    { field: 'deliveryLeadMs', code: 'range', min: 300, max: 10000 },
  ], 'a non-number blocks the save');
});

test('media parameter ranges come from profileLimits: steps, seeds, clamping and display', () => {
  // A range is only usable when the Host reported both bounds; optional step / default are validated.
  assert.deepEqual(profileRange({ min: 0.5, max: 1.5, default: 1 }), { min: 0.5, max: 1.5, default: 1 });
  assert.deepEqual(profileRange({ min: 0.5, max: 1.5, step: 0.1, default: 7, junk: true }), { min: 0.5, max: 1.5, step: 0.1 });
  for (const bad of [null, undefined, 42, 'x', {}, { min: 1 }, { min: 2, max: 1 }, { min: '0', max: 1 }, { min: 0, max: Number.NaN }, { min: 0, max: Infinity }]) {
    assert.equal(profileRange(bad), null, String(bad));
  }
  assert.deepEqual(mediaParamRange(LIMITS, 'volumeDb'), { min: -20, max: 16, default: 0 });
  assert.equal(mediaParamRange(undefined, 'volumeDb'), null);
  assert.equal(mediaParamRange(null, 'speechRate'), null);
  assert.equal(mediaParamRange({ speechRate: { min: 1, max: 2 } }, 'deliveryLeadMs'), null, 'a missing key is not a range');

  // Steps are derived from the range unless the Host pins one.
  assert.equal(mediaParamStep('speechRate', { min: 0.5, max: 1.5 }), 0.05);
  assert.equal(mediaParamStep('speechRate', { min: 0.25, max: 3 }), 0.1);
  assert.equal(mediaParamStep('volumeDb', { min: -20, max: 16 }), 1);
  assert.equal(mediaParamStep('deliveryLeadMs', { min: 300, max: 2000 }), 50);
  assert.equal(mediaParamStep('deliveryLeadMs', { min: 300, max: 10000 }), 100);
  assert.equal(mediaParamStep('speechRate', { min: 0.5, max: 1.5, step: 0.01 }), 0.01);

  // Turning off "follow the service default" starts at the Host-reported default.
  assert.equal(mediaParamSeed('speechRate', { min: 0.5, max: 1.5, default: 1 }), 1);
  assert.equal(mediaParamSeed('volumeDb', { min: -20, max: 16, default: 0 }), 0);
  assert.equal(mediaParamSeed('deliveryLeadMs', { min: 300, max: 10000, default: 2000 }), 2000);
  // Without a default: the midpoint snapped to the step grid (no float noise).
  assert.equal(mediaParamSeed('speechRate', { min: 0.5, max: 1.5 }), 1);
  assert.equal(mediaParamSeed('volumeDb', { min: -20, max: 16 }), -2);
  assert.equal(mediaParamSeed('deliveryLeadMs', { min: 300, max: 2300 }), 1300);

  assert.equal(clampToRange(9, { min: 0.5, max: 1.5 }), 1.5);
  assert.equal(clampToRange(-9, { min: 0.5, max: 1.5 }), 0.5);
  assert.equal(clampToRange(1.2, { min: 0.5, max: 1.5 }), 1.2);

  assert.equal(formatMediaParam('speechRate', 1), '1.00');
  assert.equal(formatMediaParam('speechRate', 1.2), '1.20');
  assert.equal(formatMediaParam('volumeDb', -3), '-3 dB');
  assert.equal(formatMediaParam('deliveryLeadMs', 2000), '2000 ms');
});

test('media parameters normalize: null kept, numbers clamped, legacy volume ignored, missing limits fall back', () => {
  // null = follow the service default: kept as is.
  const kept = normalizeSettings({ profile: { speechRate: null, volumeDb: null, deliveryLeadMs: null } }, false, LIMITS);
  assert.equal(kept.profile.speechRate, null);
  assert.equal(kept.profile.volumeDb, null);
  assert.equal(kept.profile.deliveryLeadMs, null);

  // Explicit numbers inside the closed interval are kept, the edges included.
  const inside = normalizeSettings({ profile: { speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800 } }, false, LIMITS);
  assert.equal(inside.profile.speechRate, 1.2);
  assert.equal(inside.profile.volumeDb, -3);
  assert.equal(inside.profile.deliveryLeadMs, 800);
  const edges = normalizeSettings({ profile: { speechRate: 0.5, volumeDb: 16, deliveryLeadMs: 10000 } }, false, LIMITS);
  assert.equal(edges.profile.speechRate, 0.5);
  assert.equal(edges.profile.volumeDb, 16);
  assert.equal(edges.profile.deliveryLeadMs, 10000);

  // Out-of-range numbers are clamped (the service rejects the whole request otherwise).
  const clamped = normalizeSettings({ profile: { speechRate: 9, volumeDb: -40, deliveryLeadMs: 50 } }, false, LIMITS);
  assert.equal(clamped.profile.speechRate, 1.5);
  assert.equal(clamped.profile.volumeDb, -20);
  assert.equal(clamped.profile.deliveryLeadMs, 300);

  // Anything that is not a finite number falls back to the service default.
  const garbage = normalizeSettings({ profile: { speechRate: 'fast', volumeDb: Number.NaN, deliveryLeadMs: Infinity } }, false, LIMITS);
  assert.equal(garbage.profile.speechRate, null);
  assert.equal(garbage.profile.volumeDb, null);
  assert.equal(garbage.profile.deliveryLeadMs, null);

  // The legacy linear `volume` (0..1) is never read and never back-filled.
  const legacy = normalizeSettings({ profile: { volume: 0.7, speechRate: 1.2 } }, false, LIMITS);
  assert.equal(legacy.profile.volumeDb, null);
  assert.equal('volume' in legacy.profile, false);
  assert.equal(legacy.profile.speechRate, 1.2);
  assert.equal(legacy.profile.deliveryLeadMs, null);

  // Without usable profileLimits a number cannot be verified: follow the service default.
  const noLimits = normalizeSettings({ profile: { speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800 } });
  assert.equal(noLimits.profile.speechRate, null);
  assert.equal(noLimits.profile.volumeDb, null);
  assert.equal(noLimits.profile.deliveryLeadMs, null);
  const badLimits = normalizeSettings({ profile: { speechRate: 1.2 } }, false, { speechRate: { min: 'x', max: 2 }, volumeDb: null });
  assert.equal(badLimits.profile.speechRate, null);

  // Defaults and sparse payloads: everything follows the service default.
  const sparse = normalizeSettings({});
  assert.equal(sparse.profile.speechRate, null);
  assert.equal(sparse.profile.volumeDb, null);
  assert.equal(sparse.profile.deliveryLeadMs, null);
  assert.deepEqual(normalizeProfile(null).speechRate, null);
  assert.equal(normalizeProfile({ speechRate: 9 }, LIMITS).speechRate, 1.5);

  // The state snapshot normalizes with its own `profileLimits` when it carries one.
  const stateWithout = normalizeState({ settings: { profile: { speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 800 } } });
  assert.equal(stateWithout.settings.profile.speechRate, null);
  assert.equal(stateWithout.settings.profile.volumeDb, null);
  assert.equal(stateWithout.settings.profile.deliveryLeadMs, null);
  const stateWith = normalizeState({
    settings: { profile: { speechRate: 1.2, volumeDb: -3, deliveryLeadMs: 50 } },
    profileLimits: LIMITS,
  });
  assert.equal(stateWith.settings.profile.speechRate, 1.2);
  assert.equal(stateWith.settings.profile.volumeDb, -3);
  assert.equal(stateWith.settings.profile.deliveryLeadMs, 300);
});

test('media parameter copy exists in both dictionaries and the stale "not supported" copy is gone', () => {
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of [
    'settings.profile.speechRate',
    'settings.profile.volumeDb',
    'settings.profile.deliveryLeadMs',
    'settings.profile.mediaTitle',
    'settings.profile.mediaHint',
    'settings.profile.mediaFollow',
    'settings.profile.mediaFollowField',
    'settings.profile.mediaServerDefault',
    'settings.profile.mediaRange',
    'settings.profile.mediaNoLimits',
  ]) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.deepEqual(placeholders(zh['settings.profile.mediaFollowField']), ['field']);
  assert.deepEqual(placeholders(zh['settings.profile.mediaRange']), ['max', 'min', 'step']);
  // The copy says what the parameters do and do not affect.
  assert.ok(zh['settings.profile.mediaHint'].includes('实时通话') && zh['settings.profile.mediaHint'].includes('试听') && zh['settings.profile.mediaHint'].includes('重连'));
  assert.ok(en['settings.profile.mediaHint'].includes('live calls only') && en['settings.profile.mediaHint'].includes('preview') && en['settings.profile.mediaHint'].includes('reconnect'));
  for (const dict of [zh, en]) {
    assert.equal('settings.profile.unsupported' in dict, false, 'the stale key is removed');
    assert.equal('settings.profile.volume' in dict, false, 'the legacy linear volume label is removed');
    for (const value of Object.values(dict)) {
      assert.equal(String(value).includes('服务端暂不支持'), false);
      assert.equal(String(value).includes('does not support this yet'), false);
    }
  }
});

const VALID_QUESTION = {
  requestId: 'q1',
  kind: 'question',
  sessionId: 's1',
  payload: { questions: [{ id: 'q1', question: 'Pick one' }] },
  questions: [
    { id: 'q1', question: 'Pick one', header: 'Choice', multiSelect: true, options: [{ label: 'A' }, { label: 'B', description: 'second' }] },
  ],
  forwardedToMoss: true,
  createdAt: 10,
};

const VALID_APPROVAL = {
  requestId: 'a1',
  kind: 'approval',
  sessionId: 's1',
  toolName: 'bash',
  payload: { toolName: 'bash', callId: 'c1', reason: 'runs a command' },
  questions: [],
  forwardedToMoss: false,
  createdAt: 11,
};

const VALID_TASK = {
  taskId: 't1',
  delegationId: 'd1',
  target: { sessionId: 's1', title: 'Demo' },
  objective: 'Ship the release',
  status: 'running',
  createdAt: 1,
  updatedAt: 2,
  progress: [{ at: 2, text: 'half way', source: 'backend-tool' }],
  progressTotal: 1,
};

test('normalizeState validates interactions recursively and drops malformed entries', () => {
  assert.equal(normalizeState(null), null);
  const state = normalizeState({
    state: 'attached',
    call: { callId: 'c1', state: 'attached', targetSessionIds: ['s1', 7, null] },
    targetSessionId: 's1',
    target: { sessionId: 's1', title: 'Demo' },
    muted: true,
    pendingInteractions: [
      VALID_QUESTION,
      VALID_APPROVAL,
      { requestId: 'q1', kind: 'question' }, // missing everything else
      { requestId: 5, kind: 'question', sessionId: 's1', payload: {}, questions: [], forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-kind', kind: 'other', sessionId: 's1', payload: {}, questions: [], forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-session', kind: 'approval', sessionId: '', payload: {}, questions: [], forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-payload-null', kind: 'approval', sessionId: 's1', payload: null, questions: [], forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-payload-array', kind: 'approval', sessionId: 's1', payload: [], questions: [], forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-questions', kind: 'question', sessionId: 's1', payload: {}, questions: 'nope', forwardedToMoss: false, createdAt: 1 },
      { requestId: 'bad-forwarded', kind: 'question', sessionId: 's1', payload: {}, questions: [], forwardedToMoss: 'yes', createdAt: 1 },
      { requestId: 'bad-created', kind: 'question', sessionId: 's1', payload: {}, questions: [], forwardedToMoss: false, createdAt: 'yesterday' },
      {
        requestId: 'q-valid-mixed',
        kind: 'question',
        sessionId: 's1',
        payload: {},
        questions: [
          null,
          { id: 1, question: 'numeric id' },
          { id: 'ok', question: 'valid', options: [{ label: 'X' }, { label: 5 }, null] },
          { id: 'bad-options', question: 'options not array', options: 'nope' },
        ],
        forwardedToMoss: false,
        createdAt: 5,
      },
      null,
      'nope',
    ],
    tasks: [
      VALID_TASK,
      { taskId: 't-missing', status: 'running' }, // missing target/objective/updatedAt/progress...
      { status: 'running' },
      { ...VALID_TASK, taskId: 't-no-title', target: { sessionId: 's1' } },
      { ...VALID_TASK, taskId: 't-no-target', target: null },
      { ...VALID_TASK, taskId: 't-unknown-status', status: 'exploded' },
      { ...VALID_TASK, taskId: 't-no-objective', objective: undefined },
      { ...VALID_TASK, taskId: 't-no-updated', updatedAt: 'soon' },
      { ...VALID_TASK, taskId: 't-no-progress', progress: 'none' },
      { ...VALID_TASK, taskId: 't-mixed-progress', progress: [null, { at: 1, text: 5, source: 'x' }, { at: 3, text: 'ok', source: 'host' }] },
      null,
    ],
    lastError: { code: 'x', message: 'boom' },
    toolRegistryAvailable: true,
    toolRegistryError: null,
    version: '0.0.1',
  });
  assert.equal(state.state, 'attached');
  assert.equal(state.muted, true);
  assert.deepEqual(state.call.targetSessionIds, ['s1']);
  assert.deepEqual(state.pendingInteractions.map((entry) => entry.requestId), ['q1', 'a1', 'q-valid-mixed']);
  const mixed = state.pendingInteractions.find((entry) => entry.requestId === 'q-valid-mixed');
  assert.deepEqual(mixed.questions, [{ id: 'ok', question: 'valid', options: [{ label: 'X' }] }]);
  const question = state.pendingInteractions[0];
  assert.equal(question.forwardedToMoss, true);
  assert.equal(question.questions[0].multiSelect, true);
  assert.deepEqual(question.questions[0].options, [{ label: 'A' }, { label: 'B', description: 'second' }]);
  assert.deepEqual(state.tasks.map((task) => task.taskId), ['t1', 't-mixed-progress']);
  const mixedTask = state.tasks.find((task) => task.taskId === 't-mixed-progress');
  assert.deepEqual(mixedTask.progress, [{ at: 3, text: 'ok', source: 'host' }]);
  assert.equal(mixedTask.progressTotal, 1);
  assert.equal(state.tasks[0].target.title, 'Demo');
  assert.equal(state.tasks[0].updatedAt, 2);
  assert.equal(state.lastError.message, 'boom');
  assert.equal(state.toolRegistryAvailable, true);
  assert.equal(state.toolRegistryError, null);
});

test('normalizeState supplies default settings structure when settings are sparse or malformed', () => {
  const sparse = normalizeState({});
  assert.equal(sparse.state, 'idle');
  assert.equal(sparse.call.callId, null);
  assert.deepEqual(sparse.pendingInteractions, []);
  assert.deepEqual(sparse.tasks, []);
  assert.equal(sparse.toolRegistryAvailable, false);
  assert.equal(sparse.toolRegistryError, null);
  assert.equal(sparse.settings.gateway.port, 17862);
  assert.equal(sparse.settings.gateway.tailscaleEnabled, false);
  assert.deepEqual(sparse.settings.gateway.sourceAllowlist, []);
  assert.deepEqual(sparse.settings.allowedSessionIds, []);
  assert.equal(sparse.settings.profile.personaName, '小莫');
  assert.equal(sparse.settings.profile.outputSampleRate, 24000);
  assert.equal(sparse.settings.profile.wakePolicy, 'speech');
  assert.equal(sparse.settings.summarizer, null);
  assert.equal(sparse.settings.timelineReceipts, true);
  assert.deepEqual(sparse.settings.credentials, {});
  assert.equal(sparse.settings.summarizerCloudConsent, false);

  const malformed = normalizeState({
    settings: {
      gateway: { port: 'not-a-port', sourceAllowlist: 'nope', tailscaleEnabled: 'yes', tailscaleAddress: 5 },
      profile: { aliases: 'nope', outputSampleRate: 123, wakePolicy: 'weird', scenarioPreset: 'unknown', speechRate: 'fast', personaName: 7 },
      summarizer: 'bad',
      timelineReceipts: 'no',
      credentials: { GOOD: { allowBackendModelRead: true }, BAD: 'x', '': { allowBackendModelRead: true } },
      allowedSessionIds: ['s1', 2, ''],
    },
  });
  assert.equal(malformed.settings.gateway.port, 17862);
  assert.deepEqual(malformed.settings.gateway.sourceAllowlist, []);
  assert.equal(malformed.settings.gateway.tailscaleEnabled, false);
  assert.equal(malformed.settings.gateway.tailscaleAddress, '');
  assert.deepEqual(malformed.settings.profile.aliases, []);
  assert.equal(malformed.settings.profile.outputSampleRate, 24000);
  assert.equal(malformed.settings.profile.wakePolicy, 'speech');
  assert.equal(malformed.settings.profile.scenarioPreset, 'normal');
  // Malformed media params fall back to null (follow the service default).
  assert.equal(malformed.settings.profile.speechRate, null);
  assert.equal(malformed.settings.profile.volumeDb, null);
  assert.equal(malformed.settings.profile.deliveryLeadMs, null);
  assert.equal(malformed.settings.profile.personaName, '小莫');
  assert.equal(malformed.settings.summarizer, null);
  assert.equal(malformed.settings.timelineReceipts, true);
  assert.deepEqual(malformed.settings.credentials, { GOOD: { allowBackendModelRead: true } });
  assert.deepEqual(malformed.settings.allowedSessionIds, ['s1']);

  const direct = normalizeSettings({ gateway: { port: 20000 }, profile: { replyLanguage: 'en' } });
  assert.equal(direct.gateway.port, 20000);
  assert.equal(direct.profile.replyLanguage, 'en');
  assert.equal(direct.profile.personaName, '小莫');
});

test('normalizeCredentialRequests dedupes by requestId and ref and bounds the list', () => {
  const notice = (requestId, ref, lastRequestedAt, extra = {}) => ({
    requestId, ref, reason: `need ${ref}`, createdAt: 1, lastRequestedAt, notifyCount: 1, caller: { sessionId: 's1' }, ...extra,
  });
  // Same requestId repeated: last occurrence wins.
  const sameId = normalizeCredentialRequests([
    notice('cred_1', 'A', 10, { notifyCount: 1 }),
    notice('cred_1', 'A', 20, { notifyCount: 2 }),
  ]);
  assert.equal(sameId.length, 1);
  assert.equal(sameId[0].notifyCount, 2);
  assert.equal(sameId[0].lastRequestedAt, 20);

  // Same ref under two requestIds: the most recent request wins, older dropped.
  const sameRef = normalizeCredentialRequests([
    notice('cred_old', 'MAIL_PASSWORD', 10),
    notice('cred_other', 'OTHER', 15),
    notice('cred_new', 'MAIL_PASSWORD', 30),
  ]);
  assert.deepEqual(new Set(sameRef.map((entry) => entry.requestId)), new Set(['cred_other', 'cred_new']));
  assert.equal(sameRef.find((entry) => entry.ref === 'MAIL_PASSWORD').requestId, 'cred_new');

  // Malformed entries are dropped.
  assert.deepEqual(normalizeCredentialRequests([null, { requestId: 'x' }, { requestId: '', ref: 'X' }, 'nope']), []);

  // Bounded to MAX entries, keeping the newest by lastRequestedAt in arrival order.
  const many = Array.from({ length: MAX_PENDING_CREDENTIAL_REQUESTS + 20 }, (_, index) => notice(`cred_${index}`, `REF_${index}`, index));
  const capped = normalizeCredentialRequests(many);
  assert.equal(capped.length, MAX_PENDING_CREDENTIAL_REQUESTS);
  assert.equal(capped[0].requestId, 'cred_20');
  assert.equal(capped[capped.length - 1].requestId, `cred_${MAX_PENDING_CREDENTIAL_REQUESTS + 19}`);
});

test('captionFollowKey changes on the newest caption even when the 50-entry buffer is full', () => {
  const entries = Array.from({ length: 50 }, (_, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', text: `line-${index}`, at: 1000 + index }));
  const keyBefore = captionFollowKey(entries);
  const slid = [...entries.slice(1), { role: 'assistant', text: 'line-50', at: 1050 }];
  assert.equal(slid.length, 50);
  assert.notEqual(captionFollowKey(slid), keyBefore);
  assert.equal(captionFollowKey(slid), captionFollowKey([...slid]));
  assert.equal(captionFollowKey([]), '');
  assert.notEqual(captionFollowKey([{ role: 'user', text: 'a', at: 1 }]), captionFollowKey([{ role: 'user', text: 'b', at: 1 }]));
});

test('normalizeLastError maps known append-rejection codes to friendly copy, keeps the code for small print, and leaves other errors verbatim', () => {
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));
  const t = (dict) => (key, params) => String(dict[key] ?? en[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) => (params && name in params ? String(params[name]) : match));

  // Exactly the four known append-rejection codes are mapped (no prototype keys).
  assert.deepEqual(Object.keys(LAST_ERROR_MESSAGE_KEYS).sort(), ['content_too_long', 'delegation_terminal', 'invalid_content', 'unknown_delegation_id']);
  assert.equal(lastErrorMessageKey('delegation_terminal'), 'error.code.delegation_terminal');
  assert.equal(lastErrorMessageKey('unknown_delegation_id'), 'error.code.unknown_delegation_id');
  assert.equal(lastErrorMessageKey('content_too_long'), 'error.code.content_too_long');
  assert.equal(lastErrorMessageKey('invalid_content'), 'error.code.invalid_content');
  assert.equal(lastErrorMessageKey('boom'), null);
  assert.equal(lastErrorMessageKey(undefined), null);
  assert.equal(lastErrorMessageKey(42), null);
  assert.equal(lastErrorMessageKey(''), null);
  assert.equal(lastErrorMessageKey('toString'), null);
  assert.equal(lastErrorMessageKey('__proto__'), null);
  // Every mapped key exists in both dictionaries.
  for (const key of Object.values(LAST_ERROR_MESSAGE_KEYS)) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0);
  }

  const expectedZh = {
    delegation_terminal: '旧任务回执已失效，结果已存入本地记录',
    unknown_delegation_id: '旧任务在服务端已过期，结果可通过任务查询获取',
    content_too_long: '内容超长已截断',
    invalid_content: '内容无效',
  };
  for (const [code, text] of Object.entries(expectedZh)) {
    // Known code: friendly Chinese copy replaces the raw server message; the code is kept for small print.
    assert.deepEqual(normalizeLastError({ code, message: 'request could not be accepted' }, t(zh)), { text, code, mapped: true });
    // English dictionary: the mapped key is translated and the raw message is gone too.
    const mappedEn = normalizeLastError({ code, message: 'request could not be accepted' }, t(en));
    assert.equal(mappedEn.code, code);
    assert.equal(mappedEn.mapped, true);
    assert.equal(mappedEn.text, en[`error.code.${code}`]);
    assert.equal(mappedEn.text.includes('request could not be accepted'), false);
  }

  // Unknown code / missing code keep the existing status.lastError template with the Host message.
  assert.deepEqual(normalizeLastError({ code: 'boom', message: '连接中断' }, t(zh)), { text: '错误：连接中断', code: 'boom', mapped: false });
  assert.deepEqual(normalizeLastError({ code: 'boom', message: 'reset' }, t(en)), { text: 'Error: reset', code: 'boom', mapped: false });
  assert.deepEqual(normalizeLastError({ message: 'plain' }, t(en)), { text: 'Error: plain', code: null, mapped: false });
  assert.deepEqual(normalizeLastError({ code: '', message: 'empty code' }, t(en)), { text: 'Error: empty code', code: null, mapped: false });
  // A Host error whose message happens to be a known code's raw text is NOT remapped without the code.
  assert.deepEqual(normalizeLastError({ message: 'request could not be accepted' }, t(en)), { text: 'Error: request could not be accepted', code: null, mapped: false });

  // Malformed input renders nothing.
  assert.equal(normalizeLastError(null, t(zh)), null);
  assert.equal(normalizeLastError(undefined, t(zh)), null);
  assert.equal(normalizeLastError('nope', t(zh)), null);
  assert.equal(normalizeLastError({ code: 'delegation_terminal', message: 5 }, t(zh)), null);
});

/* -------------------------------------------------------------------------- */
/* Voice preview (settings page): base64 -> ArrayBuffer, error mapping, text   */
/* -------------------------------------------------------------------------- */

test('decodeBase64Audio decodes canonical, padded, unpadded and whitespace base64 into a fresh ArrayBuffer', () => {
  const id3 = decodeBase64Audio('SUQz');
  assert.equal(id3.ok, true);
  assert.ok(id3.buffer instanceof ArrayBuffer, 'returns an ArrayBuffer for decodeAudioData');
  assert.equal(id3.byteLength, 3);
  assert.deepEqual([...new Uint8Array(id3.buffer)], [0x49, 0x44, 0x33]);

  const padded = decodeBase64Audio('  SGVs\nbG8=  ');
  assert.equal(padded.ok, true);
  assert.equal(new TextDecoder().decode(padded.buffer), 'Hello');
  const unpadded = decodeBase64Audio('SGVsbG8');
  assert.equal(unpadded.ok, true);
  assert.equal(new TextDecoder().decode(unpadded.buffer), 'Hello');
  const oneByte = decodeBase64Audio('AQ==');
  assert.equal(oneByte.ok, true);
  assert.deepEqual([...new Uint8Array(oneByte.buffer)], [0x01]);

  // Full binary round trip: every trailing-bit length, 0x00/0xff bytes included.
  for (const length of [1, 2, 3, 4, 5, 6, 7, 255, 256, 1000]) {
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + 11) & 0xff);
    const out = decodeBase64Audio(Buffer.from(bytes).toString('base64'));
    assert.equal(out.ok, true, `length ${length}`);
    assert.equal(out.byteLength, length);
    assert.deepEqual([...new Uint8Array(out.buffer)], [...bytes]);
  }

  // Each call allocates a new buffer: decodeAudioData may detach the one it is given.
  const first = decodeBase64Audio('SUQz');
  const second = decodeBase64Audio('SUQz');
  assert.notEqual(first.buffer, second.buffer);

  // Malformed input never throws; it reports the stable `invalid-audio` code.
  for (const bad of [
    undefined, null, 42, {}, [], '', '   ', '====', 'A', 'AQ=', 'A===', 'SGVs!G8=', 'SGVsbG8==', 'Ünicode', 'not base64 at all!',
  ]) {
    const result = decodeBase64Audio(bad);
    assert.equal(result.ok, false, `expected invalid-audio for ${String(bad)}`);
    assert.equal(result.code, 'invalid-audio');
  }
});

test('voice preview text helpers: default sentence, 100 code-point limit and trimming', () => {
  assert.equal(VOICE_PREVIEW_MAX_CHARS, 100);
  assert.ok(Array.from(VOICE_PREVIEW_DEFAULT_TEXT).length > 0 && Array.from(VOICE_PREVIEW_DEFAULT_TEXT).length <= VOICE_PREVIEW_MAX_CHARS);
  assert.equal(VOICE_PREVIEW_DEFAULT_TEXT, '你好，我是你的语音助理，很高兴认识你！');
  assert.equal(normalizePreviewText(`  ${VOICE_PREVIEW_DEFAULT_TEXT}  `), VOICE_PREVIEW_DEFAULT_TEXT);
  assert.equal(normalizePreviewText('字'.repeat(100)), '字'.repeat(100));
  assert.equal(normalizePreviewText('😀'.repeat(100)), '😀'.repeat(100), 'emoji count as one character (code point) each');
  for (const bad of ['', '   ', '字'.repeat(101), '😀'.repeat(101), null, undefined, 42]) {
    assert.equal(normalizePreviewText(bad), null);
  }
  assert.equal(clampPreviewText('x'.repeat(150)), 'x'.repeat(100));
  assert.equal(clampPreviewText('😀'.repeat(101)), '😀'.repeat(100));
  assert.equal(Array.from(clampPreviewText('😀'.repeat(101))).length, 100);
  assert.equal(clampPreviewText('short'), 'short');
  assert.equal(clampPreviewText('abcdef', 3), 'abc');
  assert.equal(clampPreviewText(undefined), '');
});

test('voice preview error mapping: Host and playback codes map to bilingual locale keys; unknown codes keep the message', () => {
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));
  const t = (dict) => (key, params) => String(dict[key] ?? en[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) => (params && name in params ? String(params[name]) : match));

  assert.equal(previewErrorMessageKey('moss-concertante/invalid-moss-key'), 'settings.profile.voicePreviewError.invalidKey');
  assert.equal(previewErrorMessageKey('invalid-moss-key'), 'settings.profile.voicePreviewError.invalidKey');
  assert.equal(previewErrorMessageKey('moss-concertante/missing-moss-key'), 'settings.profile.voicePreviewError.missingKey');
  assert.equal(previewErrorMessageKey('moss-concertante/voice-unavailable'), 'settings.profile.voicePreviewError.voiceUnavailable');
  assert.equal(previewErrorMessageKey('moss-concertante/tts-failed'), 'settings.profile.voicePreviewError.ttsFailed');
  assert.equal(previewErrorMessageKey('moss-concertante/timeout'), 'settings.profile.voicePreviewError.timeout');
  assert.equal(previewErrorMessageKey('moss-concertante/cancelled'), 'settings.profile.voicePreviewError.cancelled');
  assert.equal(previewErrorMessageKey('invalid-audio'), 'settings.profile.voicePreviewError.invalidAudio');
  assert.equal(previewErrorMessageKey('unsupported'), 'settings.profile.voicePreviewError.unsupported');
  assert.equal(previewErrorMessageKey('playback-failed'), 'settings.profile.voicePreviewError.playbackFailed');
  for (const unknown of ['boom', '', undefined, null, 42, 'toString', '__proto__', 'moss-concertante/boom']) {
    assert.equal(previewErrorMessageKey(unknown), null, String(unknown));
  }

  // Every mapped key exists (non-empty) in both dictionaries.
  for (const key of Object.values(PREVIEW_ERROR_MESSAGE_KEYS)) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0);
  }
  for (const key of [
    'settings.profile.voicePreview',
    'settings.profile.voicePreviewLoading',
    'settings.profile.voicePreviewStop',
    'settings.profile.voicePreviewNeedsVoice',
    'settings.profile.voicePreviewText',
    'settings.profile.voicePreviewTextHint',
    'settings.profile.voicePreviewError.generic',
  ]) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
  }
  // Bilingual placeholder balance for every preview copy key.
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of Object.keys(zh).filter((name) => name.startsWith('settings.profile.voicePreview'))) {
    assert.ok(typeof en[key] === 'string', `en dictionary has ${key}`);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }

  // Known codes render fixed localized copy; the raw Host detail is not shown.
  const timeoutZh = previewErrorText('moss-concertante/timeout', 'raw host detail', t(zh));
  assert.equal(timeoutZh, zh['settings.profile.voicePreviewError.timeout']);
  assert.equal(timeoutZh.includes('raw host detail'), false);
  assert.equal(previewErrorText('moss-concertante/invalid-moss-key', 'x', t(en)), en['settings.profile.voicePreviewError.invalidKey']);
  assert.equal(previewErrorText('moss-concertante/voice-unavailable', 'x', t(zh)), zh['settings.profile.voicePreviewError.voiceUnavailable']);
  assert.equal(previewErrorText('moss-concertante/missing-moss-key', undefined, t(en)), en['settings.profile.voicePreviewError.missingKey']);
  // Template codes interpolate the (already Host-scrubbed) message.
  assert.ok(previewErrorText('moss-concertante/tts-failed', 'HTTP 500', t(zh)).includes('HTTP 500'));
  assert.ok(previewErrorText('playback-failed', 'decode error', t(en)).includes('decode error'));
  // Unknown codes fall back to the generic template with the message or, failing that, the code.
  assert.ok(previewErrorText('moss-concertante/boom', '连接中断', t(zh)).includes('连接中断'));
  assert.ok(previewErrorText('boom', 'reset', t(en)).includes('reset'));
  assert.ok(previewErrorText('boom', '', t(en)).includes('boom'));
  assert.ok(previewErrorText('boom', undefined, t(en)).includes('boom'));
  assert.equal(previewErrorText('boom', 'reset', t(en)).includes('settings.profile.voicePreviewError'), false, 'no raw locale key leaks');
});

/* -------------------------------------------------------------------------- */
/* Voice dropdown labels                                                       */
/* -------------------------------------------------------------------------- */

test('voiceOptionLabel names every dropdown row and never shows a bare UUID', () => {
  const zh = JSON.parse(readFileSync(new URL('../../locale/zh.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../locale/en.json', import.meta.url), 'utf8'));
  const t = (dict) => (key, params) => String(dict[key] ?? en[key] ?? key).replace(/\{(\w+)\}/gu, (match, name) => (params && name in params ? String(params[name]) : match));

  const LONG_ID = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
  const OTHER_ID = 'abcdef12-3456-7890-abcd-ef1234567890';
  const voices = [
    { id: 'v1', name: 'Voice One' },
    { id: 'v2', name: '  温柔女声  ' },
    { id: 'voice-3', name: '' },
    { id: 'voice-4' },
    { id: 'voice-5', name: null },
    // The Host mirrors a nameless upstream voice as name === id.
    { id: LONG_ID, name: LONG_ID },
  ];

  // No selection: the official default voice, whether or not the list is loaded.
  assert.deepEqual(voiceOptionLabel('', voices, true, t(zh)), { kind: 'default', text: '官方默认音色' });
  assert.deepEqual(voiceOptionLabel('', [], false, t(en)), { kind: 'default', text: 'Official default voice' });

  // Listed voices show their name; a missing, blank or id-identical name falls back to the short id.
  assert.deepEqual(voiceOptionLabel('v1', voices, true, t(zh)), { kind: 'listed', text: 'Voice One' });
  assert.deepEqual(voiceOptionLabel('v2', voices, false, t(zh)), { kind: 'listed', text: '温柔女声' });
  assert.deepEqual(voiceOptionLabel('voice-3', voices, true, t(zh)), { kind: 'listed', text: 'voice-3' });
  assert.deepEqual(voiceOptionLabel('voice-4', voices, true, t(zh)), { kind: 'listed', text: 'voice-4' });
  assert.deepEqual(voiceOptionLabel('voice-5', voices, true, t(zh)), { kind: 'listed', text: 'voice-5' });
  assert.deepEqual(voiceOptionLabel(LONG_ID, voices, true, t(zh)), { kind: 'listed', text: '9f8e7d6c' });

  // A selection that is not in the list never renders the bare id: a placeholder
  // until the list was loaded, "custom voice (short id)" afterwards.
  assert.deepEqual(voiceOptionLabel(LONG_ID, [], false, t(zh)), { kind: 'pending', text: '加载音色列表后显示名称' });
  assert.deepEqual(voiceOptionLabel(LONG_ID, [], false, t(en)), { kind: 'pending', text: 'Load the voice list to show names' });
  assert.deepEqual(voiceOptionLabel('custom-id', voices, false, t(zh)), { kind: 'pending', text: '加载音色列表后显示名称' });
  // A voice that is already in the list is named even while a reload is in flight.
  assert.deepEqual(voiceOptionLabel(LONG_ID, voices, false, t(zh)), { kind: 'listed', text: '9f8e7d6c' });
  assert.deepEqual(voiceOptionLabel(LONG_ID, [], true, t(zh)), { kind: 'custom', text: '自定义音色（9f8e7d6c）' });
  assert.deepEqual(voiceOptionLabel(OTHER_ID, voices, true, t(en)), { kind: 'custom', text: 'Custom voice (abcdef12)' });
  // A short custom id is kept as is.
  assert.deepEqual(voiceOptionLabel('my-voice', voices, true, t(en)), { kind: 'custom', text: 'Custom voice (my-voice)' });

  for (const [id, list, loaded] of [
    [LONG_ID, [], false], [LONG_ID, [], true], [LONG_ID, voices, false], [LONG_ID, voices, true], [LONG_ID, [{ id: LONG_ID }], true],
    [OTHER_ID, [], false], [OTHER_ID, voices, true],
  ]) {
    for (const dict of [zh, en]) {
      const label = voiceOptionLabel(id, list, loaded, t(dict));
      assert.equal(label.text.includes(id), false, `no bare UUID for ${label.kind}`);
    }
  }

  // Malformed list entries are ignored instead of throwing.
  assert.deepEqual(voiceOptionLabel('v1', [null, 'nope', 42, { id: 'v1', name: 'Voice One' }], true, t(zh)), { kind: 'listed', text: 'Voice One' });
  assert.deepEqual(voiceOptionLabel('v1', [null, undefined], true, t(zh)), { kind: 'custom', text: '自定义音色（v1）' });

  // Both dictionaries carry the two new keys with balanced placeholders.
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of ['settings.profile.voicePending', 'settings.profile.voiceCustom']) {
    assert.equal(typeof zh[key], 'string', `zh dictionary has ${key}`);
    assert.equal(typeof en[key], 'string', `en dictionary has ${key}`);
    assert.ok(zh[key].length > 0 && en[key].length > 0);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.deepEqual(placeholders(zh['settings.profile.voiceCustom']), ['id']);
});

test('normalizeTranscript keeps arrival order (never sorts by at) and keeps only the newest 50 entries', () => {
  const raw = [
    { role: 'user', text: 'clock-300', at: 300 },
    { role: 'assistant', text: 'clock-100', at: 100 },
    { role: 'user', text: 'clock-200', at: 200 },
  ];
  assert.deepEqual(normalizeTranscript(raw), raw, 'out-of-order `at` values are preserved as-is');
  const many = Array.from({ length: 55 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `line-${index}`,
    at: 10_000 - index,
  }));
  const out = normalizeTranscript(many);
  assert.equal(out.length, 50);
  assert.deepEqual(out.map((entry) => entry.text), many.slice(-50).map((entry) => entry.text), 'arrival order kept, oldest 5 dropped');
  assert.deepEqual(out.map((entry) => entry.at), many.slice(-50).map((entry) => entry.at));
});
