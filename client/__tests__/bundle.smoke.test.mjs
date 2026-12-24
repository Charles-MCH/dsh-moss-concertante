/**
 * Smoke test for the built client artifact (`dist/client/index.js`).
 *
 * Run after `npx tsc -p tsconfig.client.json && node client/bundle.mjs`:
 *   `node --test client/__tests__/bundle.smoke.test.mjs`
 *
 * The bundle is executed exactly as the browser would (a classic script that
 * calls `window.__ModuleLoader__.load`), with a minimal React/ReactDOM stub
 * and a fake DSH context. A tiny path-keyed hooks runtime renders the
 * registered slot components, so the overlay, the interaction cards and the
 * settings cards run their real code paths and their click handlers reach the
 * RPC stub. Function components receive their exact props (null included), so
 * a `h(Component, null)` mistake fails here.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, '..', '..', 'dist', 'client', 'index.js');
const { STYLES } = await import('../styles.ts');
const { VOICE_PREVIEW_DEFAULT_TEXT } = await import('../pure.ts');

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

const SETTINGS = {
  allowedSessionIds: ['s1'],
  profile: PROFILE,
  gateway: { port: 17862, tailscaleEnabled: false, tailscaleAddress: '', sourceAllowlist: [] },
  summarizer: null,
  timelineReceipts: true,
  credentials: { SITE_PASSWORD: { allowBackendModelRead: false } },
};

const PROFILE_LIMITS = {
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

const QUESTION = {
  requestId: 'q_1',
  kind: 'question',
  sessionId: 's1',
  payload: { questions: [] },
  questions: [
    { id: 'q1', question: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }] },
  ],
  forwardedToMoss: true,
  createdAt: 1,
};

const APPROVAL = {
  requestId: 'a_1',
  kind: 'approval',
  sessionId: 's1',
  toolName: 'run_command',
  payload: { toolName: 'run_command', callId: 'c1', reason: 'writes files', toolArguments: { command: 'npm run build', cwd: '/repo' } },
  questions: [],
  forwardedToMoss: false,
  createdAt: 2,
};

const APPROVAL_WITHOUT_ARGS = {
  requestId: 'a_2',
  kind: 'approval',
  sessionId: 's1',
  toolName: 'write_file',
  payload: { toolName: 'write_file', callId: 'c2', reason: 'writes files' },
  questions: [],
  forwardedToMoss: false,
  createdAt: 3,
};

const STATE = {
  state: 'attached',
  callState: 'attached',
  call: { callId: 'call1', state: 'attached', sessionId: 'moss1', targetSessionId: 's1', muted: false, startedAt: Date.now() - 5000, lastError: null, targetSessionIds: ['s1'] },
  targetSessionId: 's1',
  target: { sessionId: 's1', title: 'Demo session' },
  muted: false,
  settings: { ...SETTINGS, summarizerCloudConsent: false, currentTarget: 's1' },
  summarizerCloudConsent: false,
  pendingInteractions: [QUESTION, APPROVAL, APPROVAL_WITHOUT_ARGS],
  tasks: [
    { taskId: 't1', delegationId: 'd1', target: { sessionId: 's1', title: 'Demo session' }, objective: 'Ship the release', status: 'running', createdAt: 1, updatedAt: 2, progress: [{ at: 2, text: 'half way', source: 'backend-tool' }], progressTotal: 1 },
  ],
  lastError: null,
  toolRegistryAvailable: false,
  toolRegistryError: 'cannot resolve @deepseek-ai/dsh-tools/pipeline',
  version: '0.0.1',
};

const SESSIONS = {
  sessions: [{ sessionId: 's1', title: 'Demo session', workspace: 'repo', updatedAt: 1, running: true, allowed: true }],
  available: [
    { sessionId: 's1', title: 'Demo session', workspace: 'repo', updatedAt: 1, running: true, allowed: true },
    { sessionId: 's2', title: 'Other session', workspace: 'repo', updatedAt: 2, running: false, allowed: false },
  ],
  allowedSessionIds: ['s1'],
  currentTarget: 's1',
};

const CREDENTIALS = {
  credentials: [
    { ref: 'MOSS_LIVE_API_KEY', kind: 'moss', configured: true, writable: true, allowBackendModelRead: false, required: true },
    { ref: 'SITE_PASSWORD', kind: 'user', configured: true, masked: '****', writable: true, allowBackendModelRead: false, required: false },
  ],
};

/* -------------------------------------------------------------------------- */
/* Minimal React + path-keyed hooks runtime                                    */
/* -------------------------------------------------------------------------- */

function createRuntime() {
  const instances = new Map();
  const typeIds = new Map();
  let current = null;

  const typeKey = (type) => {
    if (!typeIds.has(type)) typeIds.set(type, typeIds.size);
    return typeIds.get(type);
  };
  const slot = (initial) => {
    const index = current.index++;
    const existing = current.hooks[index];
    if (existing !== undefined) return existing;
    const created = { value: typeof initial === 'function' ? initial() : initial };
    current.hooks[index] = created;
    return created;
  };
  const sameDeps = (left, right) =>
    Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
      let resolved = props === undefined ? null : props;
      if (flat.length > 0) resolved = { ...(props ?? {}), children: flat.length === 1 ? flat[0] : flat };
      return { type, props: resolved, children: flat };
    },
    useState(initial) {
      const state = slot(initial);
      return [state.value, (next) => {
        state.value = typeof next === 'function' ? next(state.value) : next;
      }];
    },
    useEffect(effect, deps) {
      const store = slot({ deps: null, cleanup: null });
      if (store.value.deps !== null && sameDeps(store.value.deps, deps)) return;
      if (typeof store.value.cleanup === 'function') store.value.cleanup();
      store.value.deps = deps ?? [];
      store.value.cleanup = effect() ?? null;
    },
    useMemo(factory, deps) {
      const store = slot({ deps: null, value: undefined });
      if (store.value.deps === null || !sameDeps(store.value.deps, deps)) {
        store.value.deps = deps ?? [];
        store.value.value = factory();
      }
      return store.value.value;
    },
    useCallback(callback, deps) {
      const store = slot({ deps: null, value: callback });
      if (store.value.deps === null || !sameDeps(store.value.deps, deps)) {
        store.value.deps = deps ?? [];
        store.value.value = callback;
      }
      return store.value.value;
    },
    useRef(initial) {
      return slot({ current: initial });
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      const store = slot({ cleanup: null });
      if (store.value.cleanup === null) store.value.cleanup = _subscribe(() => {});
      return getSnapshot();
    },
  };

  function render(node, sink, path, inPortal = false) {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((child, index) => render(child, sink, `${path}[${index}]`, inPortal)).join(' ');
    // Real portal marker produced by the react-dom stub below: children render
    // into document.body, i.e. OUTSIDE the `.mlg-root` / `.mlg-settings` tree.
    if (node !== null && typeof node === 'object' && node.__mlgPortal === true) {
      return render(node.children, sink, 'portal', true);
    }
    if (typeof node.type === 'function') {
      const key = `${path}#${typeKey(node.type)}`;
      const instance = instances.get(key) ?? { key, hooks: [], index: 0 };
      instances.set(key, instance);
      const previous = current;
      current = instance;
      instance.index = 0;
      try {
        return render(node.type(node.props), sink, `${path}>${typeKey(node.type)}`, inPortal);
      } finally {
        current = previous;
      }
    }
    if (node.type === 'style') return '';
    if (inPortal) node.__portal = true;
    sink.push(node);
    return render(node.children, sink, `${path}/${typeKey(node.type)}`, inPortal);
  }

  /** Render a slot component as the root of a tree. */
  function renderRoot(component, props, sink) {
    return render({ type: component, props: props === undefined ? null : props, children: [] }, sink, 'root');
  }

  /** Run every effect cleanup the stub collected (timers, listeners, store subscriptions). */
  function dispose() {
    for (const instance of instances.values()) {
      for (const hook of instance.hooks) {
        if (hook !== undefined && typeof hook.value?.cleanup === 'function') {
          hook.value.cleanup();
          hook.value.cleanup = null;
        }
      }
    }
  }

  return { React, renderRoot, dispose };
}

/* -------------------------------------------------------------------------- */
/* Bundle harness                                                              */
/* -------------------------------------------------------------------------- */

// Browser globals the bundle touches: the open-panel effect adds document
// listeners directly, and the store checks `document.visibilityState`.
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
  createElement() {
    return { style: {}, value: '', setAttribute() {}, select() {}, remove() {} };
  },
  execCommand() {
    return true;
  },
  body: { appendChild() {}, removeChild() {} },
};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
// A tiny in-memory localStorage so the collapse preferences can be exercised
// (and persisted across harness re-creations) without a browser.
function createMemoryStorage() {
  const entries = new Map();
  return {
    getItem(key) {
      return entries.has(String(key)) ? entries.get(String(key)) : null;
    },
    setItem(key, value) {
      entries.set(String(key), String(value));
    },
    removeItem(key) {
      entries.delete(String(key));
    },
    clear() {
      entries.clear();
    },
    key(index) {
      return [...entries.keys()][index] ?? null;
    },
    get length() {
      return entries.size;
    },
  };
}
globalThis.localStorage = createMemoryStorage();

function loadBundle() {
  const registrations = [];
  const window = { __ModuleLoader__: { load: (registration) => registrations.push(registration) } };
  new Function('window', readFileSync(bundlePath, 'utf8'))(window);
  assert.equal(registrations.length, 1, 'the bundle registers exactly one module');
  return registrations[0];
}

function createHarness(options = {}) {
  if (options.keepStorage !== true) globalThis.localStorage.clear();
  const runtime = createRuntime();
  const calls = [];
  const registered = [];
  const effects = [];

  const requireStub = (specifier) => {
    if (specifier === 'react') return runtime.React;
    if (specifier === 'react-dom') {
      // A real portal marker: rendered outside the overlay/settings subtree
      // (into document.body) instead of being inlined as a normal child.
      return { createPortal: (children, container) => ({ __mlgPortal: true, children, container }) };
    }
    throw new Error(`unexpected module request: ${specifier}`);
  };

  const plugin = loadBundle().factory(requireStub);

  const stateFixture = options.state === undefined ? STATE : { ...STATE, ...options.state };
  const fixtures = {
    state: stateFixture,
    'sessions.list': SESSIONS,
    'settings.get': {
      settings: SETTINGS,
      summarizerCloudConsent: false,
      currentTarget: 's1',
      callActive: true,
      defaults: SETTINGS,
      profileLimits: PROFILE_LIMITS,
    },
    'credentials.list': CREDENTIALS,
    'tokens.list': { tokens: [{ id: 'tk1', tokenHash: 'h', label: 'phone', createdAt: 1 }] },
    'voices.list': { data: [{ id: 'v1', name: 'Voice One' }], has_more: false, next_cursor: null },
    'settings.set': { settings: SETTINGS, summarizerCloudConsent: false, currentTarget: 's1', notice: '', requiresRestart: true },
    'credentials.toggleBackendRead': { ref: 'SITE_PASSWORD', allowBackendModelRead: true },
    'credentials.set': { ref: 'SITE_PASSWORD', configured: true, allowBackendModelRead: false },
    'credentials.dismissRequest': { ref: 'SITE_PASSWORD', dismissed: true },
    'interaction.answer': { accepted: true },
    'call.start': STATE.call,
    'call.stop': { stopped: true, callId: 'call1', state: 'idle', graceful: true, sessionClosed: true, forced: false },
    'tokens.create': { token: 'mlg_created_plaintext_SECRET_123', record: { id: 'tk1', tokenHash: 'h-new', label: 'new token', createdAt: 2 } },
    'tokens.revoke': { id: 'tk1', revoked: true },
    'gateway.candidates': {
      candidates: [],
      port: 17862,
      running: true,
      addresses: [{ address: '127.0.0.1', port: 17862, family: 'IPv4' }],
      tailscaleEnabled: false,
      tailscaleAddress: null,
      autoToken: { token: 'mlg_auto_plaintext_SECRET_456', record: { id: 'auto-9', tokenHash: 'h-auto', label: 'auto', createdAt: 1 } },
    },
  };
  Object.assign(fixtures, options.fixtures ?? {});

  const rpc = {
    async call(channel, endpoint, payload, signal) {
      calls.push({ channel, endpoint, payload, signal });
      if (typeof options.onCall === 'function') {
        const custom = await options.onCall(endpoint, payload, signal);
        if (custom !== undefined) return custom;
      }
      const value = fixtures[endpoint];
      if (value === undefined) return { ok: false, error: { code: 'moss-concertante/unknown-endpoint', message: `no fixture for ${endpoint}`, details: {} } };
      return { ok: true, value };
    },
  };

  const ctx = {
    slots: {
      register(options, component) {
        const entry = { options, component };
        registered.push(entry);
        return () => {
          const index = registered.indexOf(entry);
          if (index >= 0) registered.splice(index, 1);
        };
      },
      inject(key, callback) {
        const dispose = callback();
        return () => dispose();
      },
    },
    connection: { rpc },
    locale: {
      register: () => () => {},
      // A missing key resolves to the key itself; the translator must fall back to its own dictionary.
      bind: () => (key) => key,
    },
    effect: (setup) => {
      const dispose = setup();
      if (typeof dispose === 'function') effects.push(dispose);
    },
  };

  return { plugin, ctx, calls, registered, effects, runtime, fixtures };
}

const flush = async (times = 6) => {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function findByText(elements, text) {
  return elements.find((element) => {
    const children = element.children ?? [];
    return children.some((child) => typeof child === 'string' && child.includes(text));
  });
}

const skip = existsSync(bundlePath) ? false : 'run the client build first';

test('bundle registers the plugin and applies to a DSH-like context', { skip }, () => {
  const { plugin, ctx, registered, effects, runtime } = createHarness();
  assert.deepEqual(plugin.inject, ['slots', 'connection', 'locale']);
  plugin.apply(ctx);
  assert.deepEqual(
    registered.map((entry) => `${entry.options.name}#${entry.options.id}`),
    ['shell.overlay#moss-concertante.overlay', 'settings.section#moss-concertante', 'settings.section.icon#moss-concertante'],
  );
  assert.equal(effects.length, 1);
  assert.equal(typeof registered[0].component, 'function');
  runtime.dispose();
  effects[0]();
});

test('overlay renders, opens, and drives the control plane', { skip }, async () => {
  const { plugin, ctx, calls, registered, effects, runtime } = createHarness();
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;

  try {
    let elements = [];
    let text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('No call') || text.includes('未通话'), `the pill carries a label: ${text}`);
    assert.ok(!text.includes('overlay.title'), 'no raw dictionary key leaks');
    assert.ok(elements.some((element) => element.props?.className === 'mlg-pill'));
    assert.ok(!elements.some((element) => element.props?.className === 'mlg-panel'), 'the panel starts collapsed');

    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    pill.props.onClick();
    await flush();

    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(elements.some((element) => element.props?.className === 'mlg-panel'), `the panel opens: ${text}`);
    assert.ok(text.includes('Needs you') || text.includes('待你处理'), 'pending interactions are listed');
    assert.ok(text.includes('run_command'), 'the approval card shows the original tool name');
    assert.ok(text.includes('npm run build'), 'Host-provided tool arguments are rendered');
    assert.ok(text.includes('Tool arguments') || text.includes('工具参数'), 'the arguments block is labelled');
    assert.ok(text.includes('tool card in the target session') || text.includes('参数见目标会话工具卡片'), 'a missing payload.toolArguments points at the session tool card');
    assert.ok(text.includes('Which branch?'), 'the question card shows the original question');
    assert.ok(text.includes('任务 1') || text.includes('Tasks 1'), 'the collapsed task summary shows the total');
    assert.ok(text.includes('进行中 1') || text.includes('1 active'), 'the collapsed task summary shows the active count');
    assert.ok(!text.includes('Ship the release'), 'the task list starts collapsed');
    const tasksToggle = elements.find((element) => element.props?.id === 'mlg-tasks-toggle');
    assert.ok(tasksToggle, 'the task list has a fold toggle');
    assert.equal(tasksToggle.props['aria-expanded'], false, 'the task list starts with aria-expanded=false');
    tasksToggle.props.onClick();
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('Ship the release'), 'the task list shows the objective after expanding');
    assert.ok(
      elements.some((element) => String(element.props?.className).includes('mlg-scroll-tasks')),
      'the expanded task list is height-bounded and scrollable',
    );
    assert.equal(globalThis.localStorage.getItem('mlg.ui.tasksCollapsed'), 'false', 'expanding the task list persists the preference');
    assert.ok(text.includes('backend progress tool is unavailable') || text.includes('后端进度工具不可用'), 'the degraded tool registry is surfaced');
    assert.ok(text.includes('call record') || text.includes('通话记录'), 'the caption placeholder is honest about the missing transcript');

    const start = findByText(elements, 'Start call') ?? findByText(elements, '开始通话');
    assert.ok(start, 'the start control exists');
    start.props.onClick();
    await flush();
    assert.ok(calls.some((call) => call.channel === '/moss-concertante' && call.endpoint === 'call.start'));

    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const allow = findByText(elements, 'Allow once') ?? findByText(elements, '批准一次');
    assert.ok(allow, 'the approval card offers an explicit allow action');
    allow.props.onClick();
    await flush();
    const answer = calls.find((call) => call.endpoint === 'interaction.answer' && call.payload?.kind === 'approval');
    assert.deepEqual(answer.payload, { requestId: 'a_1', kind: 'approval', outcome: 'allowed-once' });
  } finally {
    runtime.dispose();
    effects[0]();
  }
});

test('overlay shows live captions and credential reminders, and saves the requested credential', { skip }, async () => {
  const reminder = {
    requestId: 'cred_1',
    ref: 'SITE_PASSWORD',
    reason: 'need it to log in',
    createdAt: 1,
    lastRequestedAt: 1,
    notifyCount: 1,
    caller: { sessionId: 's1' },
  };
  const { plugin, ctx, calls, registered, effects, runtime } = createHarness({
    state: {
      recentTranscript: [
        { role: 'user', text: 'Hello from the user', at: Date.now() },
        { role: 'assistant', text: 'Hello from the assistant', at: Date.now() },
      ],
      pendingCredentialRequests: [reminder],
    },
  });
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    assert.ok(pill, 'the pill renders');
    pill.props.onClick();
    await flush();

    elements = [];
    let text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('Hello from the user'), 'user caption lines are rendered');
    assert.ok(text.includes('Hello from the assistant'), 'assistant caption lines are rendered');
    assert.ok(elements.some((element) => element.props?.className === 'mlg-captions'), 'the scrolling captions list exists');
    assert.ok(text.includes('SITE_PASSWORD'), 'the requested credential ref is shown');
    assert.ok(text.includes('need it to log in'), 'the scrubbed reason is shown');

    const enter = findByText(elements, 'Enter credential') ?? findByText(elements, '去录入');
    assert.ok(enter, 'the reminder offers an entry action');
    enter.props.onClick();
    await flush();

    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const input = elements.find((element) => element.type === 'input' && element.props?.type === 'password' && element.props?.id === 'mlg-cred-cred_1');
    assert.ok(input, 'the inline credential form appears');
    input.props.onChange({ currentTarget: { value: 'top-secret-value' } });
    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const save = findByText(elements, 'Save credential') ?? findByText(elements, '保存凭据');
    assert.ok(save, 'the reminder form offers a save action');
    save.props.onClick();
    await flush();
    const saved = calls.find((call) => call.endpoint === 'credentials.set');
    assert.ok(saved, 'saving goes through credentials.set');
    assert.deepEqual(saved.payload, { ref: 'SITE_PASSWORD', value: 'top-secret-value' });
    assert.ok(!runtime.renderRoot(overlay, undefined, []).includes('top-secret-value'), 'the entered value is never rendered back');
  } finally {
    runtime.dispose();
    effects[0]();
  }
});

test('settings shows credential reminders and dismisses them through RPC', { skip }, async () => {
  const reminder = {
    requestId: 'cred_2',
    ref: 'MAIL_PASSWORD',
    reason: 'need the mailbox password',
    createdAt: 1,
    lastRequestedAt: 1,
    notifyCount: 1,
    caller: { sessionId: 's1' },
  };
  const { plugin, ctx, calls, registered, effects, runtime } = createHarness({ state: { pendingCredentialRequests: [reminder] } });
  plugin.apply(ctx);
  const section = registered.find((entry) => entry.options.name === 'settings.section').component;
  try {
    let elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    await flush();
    elements = [];
    const text = runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(text.includes('MAIL_PASSWORD'), 'the settings page shows the requested credential ref');
    assert.ok(text.includes('need the mailbox password'), 'the settings page shows the scrubbed reason');
    const dismiss = findByText(elements, 'Dismiss') ?? findByText(elements, '忽略');
    assert.ok(dismiss, 'the settings reminder can be dismissed');
    dismiss.props.onClick();
    await flush();
    const call = calls.find((candidate) => candidate.endpoint === 'credentials.dismissRequest');
    assert.ok(call, 'dismissing goes through credentials.dismissRequest');
    assert.deepEqual(call.payload, { ref: 'MAIL_PASSWORD' });
  } finally {
    runtime.dispose();
    effects[0]();
  }
});

test('settings section loads data and mutates through RPC', { skip }, async () => {
  const { plugin, ctx, calls, registered, effects, runtime } = createHarness();
  plugin.apply(ctx);
  const section = registered.find((entry) => entry.options.name === 'settings.section').component;

  try {
    let elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    await flush();
    elements = [];
    let text = runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(text.includes('Session whitelist') || text.includes('会话白名单'));
    assert.ok(text.includes('MOSS_LIVE_API_KEY'), text.slice(0, 2000));
    assert.ok(text.includes('SITE_PASSWORD'));
    assert.ok(text.includes('phone'), 'the token label is listed');
    assert.ok(text.includes('Demo session'), 'the whitelist lists sessions');
    assert.ok(!elements.some((element) => element.props?.type === 'checkbox'), 'the whitelist starts collapsed');
    const whitelistToggle = elements.find((element) => element.props?.id === 'mlg-whitelist-toggle');
    assert.ok(whitelistToggle, 'the whitelist has a fold toggle');
    assert.equal(whitelistToggle.props['aria-expanded'], false, 'the whitelist starts with aria-expanded=false');
    assert.ok(
      text.includes('已选 1 / 共 2 个会话') || text.includes('1 of 2 sessions selected'),
      `the collapsed whitelist summary shows selected/total: ${text.slice(0, 1200)}`,
    );
    assert.ok(!text.includes('Other session'), 'the full session list is hidden while collapsed');
    whitelistToggle.props.onClick();
    assert.equal(globalThis.localStorage.getItem('mlg.ui.sessionsCollapsed'), 'false', 'expanding the whitelist persists the preference');
    elements = [];
    text = runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(text.includes('Other session'), 'the whitelist lists sessions after expanding');
    assert.ok(
      elements.some((element) => String(element.props?.className).includes('mlg-scroll')),
      'the expanded whitelist is height-bounded and scrollable',
    );
    assert.ok(elements.some((element) => element.props?.id === 'mlg-gateway-port' && element.props?.value === '17862'), 'the gateway port is shown');
    assert.ok(!text.includes('settings.whitelist.title'), 'no raw dictionary key leaks');

    const checkbox = elements.find((element) => element.props?.type === 'checkbox' && element.props?.checked === false);
    assert.ok(checkbox, 'an unchecked session is offered');
    checkbox.props.onChange();
    await flush();
    const saved = calls.find((call) => call.endpoint === 'settings.set');
    assert.deepEqual(saved.payload.settings.allowedSessionIds, ['s1', 's2']);

    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const readSwitch = elements.find((element) => element.props?.role === 'switch' && String(element.props?.['aria-label']).includes('SITE_PASSWORD'));
    assert.ok(readSwitch, 'the backend-read switch exists');
    readSwitch.props.onClick();
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const dialog = elements.find((element) => element.props?.role === 'dialog');
    assert.ok(dialog, 'enabling backend read opens the risk confirmation');
    const confirm = findByText(elements, 'I understand the risk') ?? findByText(elements, '我已了解风险');
    confirm.props.onClick();
    await flush();
    const toggled = calls.find((call) => call.endpoint === 'credentials.toggleBackendRead');
    assert.deepEqual(toggled.payload, { ref: 'SITE_PASSWORD', allow: true });
  } finally {
    runtime.dispose();
    effects[0]();
  }
});

test('collapsed list preferences persist across remounts and lists collapse again', { skip }, async () => {
  // Settings whitelist: expand, then simulate a refresh with a fresh harness.
  const settings1 = createHarness();
  settings1.plugin.apply(settings1.ctx);
  const section1 = settings1.registered.find((entry) => entry.options.name === 'settings.section').component;
  try {
    let elements = [];
    settings1.runtime.renderRoot(section1, { close() {} }, elements);
    await flush(10);
    elements = [];
    settings1.runtime.renderRoot(section1, { close() {} }, elements);
    const toggle = elements.find((element) => element.props?.id === 'mlg-whitelist-toggle');
    assert.ok(toggle, 'the whitelist toggle exists');
    assert.equal(toggle.props['aria-expanded'], false);
    toggle.props.onClick();
    assert.equal(globalThis.localStorage.getItem('mlg.ui.sessionsCollapsed'), 'false');
  } finally {
    settings1.runtime.dispose();
    settings1.effects[0]?.();
  }

  const settings2 = createHarness({ keepStorage: true });
  settings2.plugin.apply(settings2.ctx);
  const section2 = settings2.registered.find((entry) => entry.options.name === 'settings.section').component;
  try {
    let elements = [];
    settings2.runtime.renderRoot(section2, { close() {} }, elements);
    await flush(10);
    elements = [];
    let text = settings2.runtime.renderRoot(section2, { close() {} }, elements);
    assert.ok(text.includes('Other session'), 'the expanded whitelist stays expanded after a remount');
    let toggle = elements.find((element) => element.props?.id === 'mlg-whitelist-toggle');
    assert.equal(toggle.props['aria-expanded'], true);
    toggle.props.onClick();
    elements = [];
    text = settings2.runtime.renderRoot(section2, { close() {} }, elements);
    assert.ok(!text.includes('Other session'), 'the expanded whitelist can be collapsed again');
    assert.equal(globalThis.localStorage.getItem('mlg.ui.sessionsCollapsed'), 'true', 'collapsing persists the preference');
    toggle = elements.find((element) => element.props?.id === 'mlg-whitelist-toggle');
    assert.equal(toggle.props['aria-expanded'], false);
  } finally {
    settings2.runtime.dispose();
    settings2.effects[0]?.();
  }

  // Overlay tasks: expand, remount, still expanded; collapse again hides the list.
  const overlay1 = createHarness();
  overlay1.plugin.apply(overlay1.ctx);
  const overlayComp1 = overlay1.registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    overlay1.runtime.renderRoot(overlayComp1, undefined, elements);
    elements.find((element) => element.props?.className === 'mlg-pill').props.onClick();
    await flush(10);
    elements = [];
    let text = overlay1.runtime.renderRoot(overlayComp1, undefined, elements);
    assert.ok(!text.includes('Ship the release'), 'the overlay task list starts collapsed');
    elements.find((element) => element.props?.id === 'mlg-tasks-toggle').props.onClick();
    assert.equal(globalThis.localStorage.getItem('mlg.ui.tasksCollapsed'), 'false');
  } finally {
    overlay1.runtime.dispose();
    overlay1.effects[0]?.();
  }

  const overlay2 = createHarness({ keepStorage: true });
  overlay2.plugin.apply(overlay2.ctx);
  const overlayComp2 = overlay2.registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    overlay2.runtime.renderRoot(overlayComp2, undefined, elements);
    elements.find((element) => element.props?.className === 'mlg-pill').props.onClick();
    await flush(10);
    elements = [];
    let text = overlay2.runtime.renderRoot(overlayComp2, undefined, elements);
    assert.ok(text.includes('Ship the release'), 'the expanded task list stays expanded after a remount');
    let toggle = elements.find((element) => element.props?.id === 'mlg-tasks-toggle');
    assert.equal(toggle.props['aria-expanded'], true);
    toggle.props.onClick();
    elements = [];
    text = overlay2.runtime.renderRoot(overlayComp2, undefined, elements);
    assert.ok(!text.includes('Ship the release'), 'the expanded task list can be collapsed again');
    assert.ok(text.includes('任务 1') || text.includes('Tasks 1'), 'the summary line stays visible when collapsed');
    assert.equal(globalThis.localStorage.getItem('mlg.ui.tasksCollapsed'), 'true', 'collapsing persists the preference');
    toggle = elements.find((element) => element.props?.id === 'mlg-tasks-toggle');
    assert.equal(toggle.props['aria-expanded'], false);
  } finally {
    overlay2.runtime.dispose();
    overlay2.effects[0]?.();
  }
});

test('expanded lists are bounded with a scrollable max-height and style tokens', () => {
  assert.match(STYLES, /\.mlg-scroll\s*\{[^}]*max-height:\s*320px;[^}]*overflow-y:\s*auto;/su);
  assert.match(STYLES, /\.mlg-scroll-tasks\s*\{[^}]*max-height:\s*240px;/su);
  assert.ok(STYLES.includes('.mlg-collapse-toggle'), 'the fold toggle has a shared compact style');
  assert.ok(STYLES.includes('--mlg-hover') && STYLES.includes('--mlg-text-2'), 'fold styles reuse the existing theme tokens');
});

test('surface styles resolve through DSH theme tokens, so light and dark follow the Host', () => {
  const rules = topLevelRules(STYLES);
  const tokenRule = rules.find((entry) => entry.selectors.includes('.mlg-root'));
  assert.ok(tokenRule, 'the token block is declared on the overlay root (and on the settings page / portaled modal)');
  const customProps = Object.entries(tokenRule.declarations).filter(([property]) => property.startsWith('--mlg-'));
  assert.ok(customProps.length >= 25, `the token block maps every local variable: ${customProps.length}`);
  for (const [property, value] of customProps) {
    assert.ok(
      value.includes('var(--dsw-') || value.includes('var(--mlg-'),
      `${property} must resolve through a DSH theme token (or another local token), got: ${value}`,
    );
  }

  // No surface may keep a palette of its own: the only literal colour left is
  // the QR quiet zone, which has to stay white in both palettes.
  for (const rule of rules) {
    if (rule === tokenRule || rule.selectors.includes('.mlg-qr')) continue;
    for (const [property, value] of Object.entries(rule.declarations)) {
      assert.equal(
        /#[0-9a-f]{3,8}\b/iu.test(value),
        false,
        `${rule.selectors.join(', ')} { ${property} } must not hard-code a colour: ${value}`,
      );
    }
  }
  const qr = rules.find((entry) => entry.selectors.includes('.mlg-qr'));
  assert.equal(qr?.declarations.background, '#ffffff', 'the QR quiet zone stays white in both palettes');

  // Hover, focus, switch, input, card and elevation surfaces read DSH tokens.
  for (const token of [
    '--dsw-alias-interactive-bg-hover-solid',
    '--dsw-alias-interactive-bg-hover-danger',
    '--dsw-alias-switch-thumb',
    '--dsw-alias-brand-primary',
    '--dsw-specific-input-major',
    '--dsw-alias-settings-card-fill',
    '--dsw-alias-settings-card-stroke',
    '--dsw-shadow-lv3',
    '--dsw-focus-ring-color',
    '--dsw-alias-label-on-color',
    '--dsw-alias-link',
    '--dsw-radius-xl',
  ]) {
    assert.ok(STYLES.includes(token), `the stylesheet maps ${token}`);
  }
  assert.match(STYLES, /\.mlg-pill:hover\s*\{[^}]*var\(--mlg-hover-solid\)/u, 'the pill hover is visible in the light palette too');
  assert.match(STYLES, /\.mlg-switch-thumb\s*\{[^}]*var\(--mlg-switch-thumb\)/u, 'the switch thumb follows the theme');
  assert.match(STYLES, /\.mlg-input::placeholder[^{]*\{[^}]*var\(--mlg-text-3\)/u, 'placeholders keep a readable colour in dark mode');
});

/* -------------------------------------------------------------------------- */
/* Minimal CSS cascade calculator (for the real-Portal computed style test)   */
/* -------------------------------------------------------------------------- */

/** Split a stylesheet into top-level style rules (nested at-rule blocks are skipped). */
function topLevelRules(css) {
  const rules = [];
  let index = 0;
  while (index < css.length) {
    while (index < css.length && /\s/u.test(css[index])) index += 1;
    if (css.startsWith('/*', index)) {
      const end = css.indexOf('*/', index + 2);
      index = end < 0 ? css.length : end + 2;
      continue;
    }
    if (index >= css.length) break;
    const brace = css.indexOf('{', index);
    if (brace < 0) break;
    const prelude = css.slice(index, brace).trim();
    let depth = 1;
    let cursor = brace + 1;
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') depth += 1;
      else if (css[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    const body = css.slice(brace + 1, cursor - 1);
    if (!prelude.startsWith('@')) {
      const declarations = {};
      for (const part of body.split(';')) {
        const colon = part.indexOf(':');
        if (colon < 0) continue;
        const property = part.slice(0, colon).trim();
        const value = part.slice(colon + 1).trim();
        if (property.length > 0 && value.length > 0) declarations[property] = value;
      }
      rules.push({ selectors: prelude.split(',').map((entry) => entry.trim()).filter(Boolean), declarations });
    }
    index = cursor;
  }
  return rules;
}

function simpleSelectorMatches(part, element) {
  if (part === '*') return true;
  let rest = part;
  const tag = /^[a-z][a-z0-9-]*/u.exec(rest);
  if (tag !== null) {
    if (tag[0] !== element.tag) return false;
    rest = rest.slice(tag[0].length);
  }
  const classes = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/gu)].map((match) => match[1]);
  if (rest.replace(/\.[A-Za-z0-9_-]+/gu, '').trim().length > 0) return false;
  return classes.every((name) => element.classes.includes(name));
}

/** Match a descendant selector against an element and its ancestors (root -> parent). */
function selectorMatches(selector, element, ancestors) {
  const parts = selector.trim().split(/\s+/u);
  if (parts.length === 0) return false;
  if (!simpleSelectorMatches(parts[parts.length - 1], element)) return false;
  let ancestorIndex = ancestors.length - 1;
  for (let part = parts.length - 2; part >= 0; part -= 1) {
    let matched = false;
    while (ancestorIndex >= 0) {
      if (simpleSelectorMatches(parts[part], ancestors[ancestorIndex])) {
        matched = true;
        ancestorIndex -= 1;
        break;
      }
      ancestorIndex -= 1;
    }
    if (!matched) return false;
  }
  return true;
}

/** Compute declarations for `target` by walking root -> target and merging matching rules. */
function computeDeclarations(rules, target, ancestors) {
  const chain = [...ancestors, target];
  const computed = {};
  for (let index = 0; index < chain.length; index += 1) {
    const element = chain[index];
    const ownAncestors = chain.slice(0, index);
    for (const rule of rules) {
      if (rule.selectors.some((selector) => selectorMatches(selector, element, ownAncestors))) {
        Object.assign(computed, rule.declarations);
      }
    }
  }
  return computed;
}

/* -------------------------------------------------------------------------- */
/* P1-1 / P2-1 / P2-2 / P3-3 / P3-5 / interaction upsert                       */
/* -------------------------------------------------------------------------- */

test('overlay renders a malformed Host snapshot without throwing (P1-1)', { skip }, async () => {
  const reminder = {
    requestId: 'cred_ok',
    ref: 'SITE_PASSWORD',
    reason: 'need the site password',
    createdAt: 1,
    lastRequestedAt: 1,
    notifyCount: 1,
    caller: { sessionId: 's1' },
  };
  const { plugin, ctx, registered, effects, runtime } = createHarness({
    state: {
      state: 'attached',
      pendingInteractions: [
        null,
        { requestId: 'broken-1', kind: 'question' },
        { requestId: 'broken-2', kind: 'approval', sessionId: 's1', payload: 'not-an-object', questions: [], forwardedToMoss: false, createdAt: 1 },
        { requestId: 'broken-3', kind: 'question', sessionId: 's1', payload: {}, questions: 'nope', forwardedToMoss: false, createdAt: 1 },
        { requestId: 'broken-4', kind: 'approval', sessionId: 's1', payload: { toolName: 'x' }, questions: [], forwardedToMoss: 'yes', createdAt: 1 },
        { requestId: 'broken-5', kind: 'approval', sessionId: 's1', payload: { toolName: 'x' }, questions: [], forwardedToMoss: false, createdAt: 'later' },
        APPROVAL,
        { ...QUESTION, questions: [null, { id: 7 }, ...QUESTION.questions] },
      ],
      tasks: [
        null,
        { taskId: 'broken-task', status: 'running' },
        { taskId: 'broken-task-2', delegationId: 'd', target: { sessionId: 's1' }, objective: 'x', status: 'running', createdAt: 1, updatedAt: 2, progress: [] },
        { ...STATE.tasks[0], progress: [null, { at: 1, text: 'kept', source: 'host' }] },
      ],
      recentTranscript: [null, 5, { role: 'user' }, { role: 'user', text: 'still here', at: 5 }],
      pendingCredentialRequests: [null, { requestId: 'cred-bad' }, reminder],
      settings: { gateway: 'oops', profile: null, allowedSessionIds: 'nope' },
    },
  });
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    assert.ok(pill, 'pill renders before the snapshot arrives');
    pill.props.onClick();
    await flush(10);
    elements = [];
    let text = '';
    assert.doesNotThrow(() => {
      text = runtime.renderRoot(overlay, undefined, elements);
    });
    text = runtime.renderRoot(overlay, undefined, []);
    assert.ok(text.includes('run_command'), 'the valid approval card is rendered');
    assert.ok(text.includes('Which branch?'), 'the valid question is kept after filtering malformed questions');
    const tasksToggle = elements.find((element) => element.props?.id === 'mlg-tasks-toggle');
    assert.ok(tasksToggle, 'the task list has a fold toggle');
    tasksToggle.props.onClick();
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('kept'), 'the valid progress entry is rendered');
    assert.ok(text.includes('still here'), 'the valid caption is rendered');
    assert.ok(text.includes('SITE_PASSWORD'), 'the valid credential reminder is rendered');
    assert.equal(text.includes('broken-'), false, 'malformed interactions/tasks are dropped before rendering');
    assert.equal(text.includes('broken-task'), false);
    const approvals = elements.filter((element) => element.props?.['data-kind'] === 'approval');
    assert.equal(approvals.length, 1, 'only the valid approval card renders');
  } finally {
    runtime.dispose();
    effects[0]?.();
  }
});

test('lastError banner: known append-rejection codes render the mapped copy plus the code in small print; unknown codes keep the Host message', { skip }, async () => {
  const openOverlay = async (lastError) => {
    const harness = createHarness({ state: { lastError } });
    harness.plugin.apply(harness.ctx);
    const overlay = harness.registered.find((entry) => entry.options.name === 'shell.overlay').component;
    let elements = [];
    harness.runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    assert.ok(pill, 'the overlay pill rendered');
    pill.props.onClick();
    await flush();
    elements = [];
    const text = harness.runtime.renderRoot(overlay, undefined, elements);
    const banner = elements.find((element) => element.props?.role === 'alert' && String(element.props?.className ?? '').includes('mlg-banner'));
    const codeBadge = banner === undefined
      ? undefined
      : (banner.children ?? []).find((child) => typeof child === 'object' && child !== null && String(child.props?.className ?? '').includes('mlg-mono'));
    return { harness, text, banner, codeBadge };
  };

  // Known code (delegation_terminal): the localized friendly copy replaces the raw server message
  // and the code is attached in small mono print.
  {
    const { harness, text, banner, codeBadge } = await openOverlay({ code: 'delegation_terminal', message: 'request could not be accepted' });
    try {
      const zh = '旧任务回执已失效，结果已存入本地记录';
      const en = 'The old task receipt has expired; the result is saved in the local record';
      assert.ok(text.includes(zh) || text.includes(en), `the mapped friendly copy is shown: ${text}`);
      assert.ok(!text.includes('request could not be accepted'), 'the raw server message is replaced for a known code');
      assert.ok(!text.includes('error.code.delegation_terminal'), 'no raw dictionary key leaks');
      assert.ok(banner, 'the lastError banner is a danger alert');
      assert.equal(banner.props['data-tone'], 'danger');
      assert.ok(codeBadge, 'the error code is rendered as a small mono badge');
      assert.ok(String(codeBadge.props.className).includes('mlg-small'), 'the code badge is small print');
      assert.equal(codeBadge.props.title, 'delegation_terminal');
      assert.ok((codeBadge.children ?? []).some((child) => typeof child === 'string' && child.includes('delegation_terminal')), 'the badge shows the code');
    } finally {
      harness.runtime.dispose();
      harness.effects[0]?.();
    }
  }

  // Second known code (unknown_delegation_id) goes through the same mapping.
  {
    const { harness, text, banner, codeBadge } = await openOverlay({ code: 'unknown_delegation_id', message: 'request could not be accepted' });
    try {
      const zh = '旧任务在服务端已过期，结果可通过任务查询获取';
      const en = 'The old task has expired on the server; the result is available through the task query';
      assert.ok(text.includes(zh) || text.includes(en), `unknown_delegation_id mapped copy: ${text}`);
      assert.ok(!text.includes('request could not be accepted'));
      assert.ok(banner);
      assert.ok(codeBadge && (codeBadge.children ?? []).some((child) => typeof child === 'string' && child.includes('unknown_delegation_id')));
    } finally {
      harness.runtime.dispose();
      harness.effects[0]?.();
    }
  }

  // Unknown code: the Host message stays verbatim in the generic template, with the code in small print.
  {
    const { harness, text, banner, codeBadge } = await openOverlay({ code: 'boom', message: 'connection reset by peer' });
    try {
      assert.ok(text.includes('connection reset by peer'), `the Host message is preserved: ${text}`);
      assert.ok(text.includes('Error:') || text.includes('错误：'), 'the generic error template is kept');
      assert.ok(banner);
      assert.ok(codeBadge && (codeBadge.children ?? []).some((child) => typeof child === 'string' && child.includes('boom')));
      assert.ok(!text.includes('error.code.boom'), 'no raw dictionary key leaks');
    } finally {
      harness.runtime.dispose();
      harness.effects[0]?.();
    }
  }
});

test('audio error banner offers a retry button that restarts local audio (P2-2)', { skip }, async () => {
  const { plugin, ctx, registered, effects, runtime } = createHarness();
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    pill.props.onClick();
    await flush(10);
    // The snapshot is live ('attached'); rendering runs the desktop-audio
    // effect, which fails with the unsupported error in Node (no AudioContext).
    runtime.renderRoot(overlay, undefined, []);
    await flush(4);
    elements = [];
    let text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(/Local audio|本机音频/.test(text) || text.includes('audio.') === false);
    const retry = () => findByText(elements, 'Retry local audio') ?? findByText(elements, '重试本机音频');
    assert.ok(retry(), `audio error banner shows a retry button: ${text.slice(0, 800)}`);
    assert.ok(text.includes('browser') || text.includes('浏览器'), 'the error text is shown next to the retry button');
    retry().props.onClick();
    await flush(6);
    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    assert.ok(retry(), 'after a failed retry the banner (and retry button) is still offered');
  } finally {
    runtime.dispose();
    effects[0]?.();
  }
});

test('portaled modal gets --mlg-* variables and base reset outside .mlg-root (P2-1)', { skip }, async () => {
  const { plugin, ctx, registered, effects, runtime } = createHarness();
  plugin.apply(ctx);
  const section = registered.find((entry) => entry.options.name === 'settings.section').component;
  try {
    runtime.renderRoot(section, { close() {} }, []);
    await flush(10);
    let elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const readSwitch = elements.find((element) => element.props?.role === 'switch' && String(element.props?.['aria-label']).includes('SITE_PASSWORD'));
    assert.ok(readSwitch, 'backend-read switch exists');
    readSwitch.props.onClick();
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const mask = elements.find((element) => element.props?.className === 'mlg-modal-mask');
    assert.ok(mask, 'modal mask exists');
    assert.equal(mask.__portal, true, 'the modal is rendered through createPortal into document.body (not inlined)');
    const dialog = elements.find((element) => element.props?.role === 'dialog');
    assert.ok(dialog, 'dialog exists');
    const actionButton = elements.slice(elements.indexOf(dialog) + 1).find((element) => element.type === 'button');
    assert.ok(actionButton, 'modal action button exists');

    const rules = topLevelRules(STYLES);
    const body = { tag: 'body', classes: [] };
    const maskStyle = computeDeclarations(rules, { tag: 'div', classes: ['mlg-modal-mask'] }, [body]);
    assert.ok(maskStyle['--mlg-tone-danger'], 'theme variables are declared on the portaled .mlg-modal-mask');
    assert.ok(maskStyle['--mlg-bg'], 'surface variable is declared on the portaled .mlg-modal-mask');
    assert.equal(maskStyle['color'], 'var(--mlg-text)', 'typography root applies to the portaled mask');
    assert.equal(maskStyle['box-sizing'], 'border-box', 'box-sizing reset also covers the mask itself');

    const buttonClasses = String(actionButton.props.className).split(/\s+/u).filter(Boolean);
    const buttonStyle = computeDeclarations(
      rules,
      { tag: 'button', classes: buttonClasses },
      [body, { tag: 'div', classes: ['mlg-modal-mask'] }, { tag: 'div', classes: ['mlg-modal'] }, { tag: 'div', classes: ['mlg-modal-actions'] }],
    );
    assert.equal(buttonStyle['box-sizing'], 'border-box', '.mlg-modal-mask * reset reaches portaled buttons');
    assert.equal(buttonStyle['font'], 'inherit', '.mlg-modal-mask button inherits fonts');
    assert.ok(buttonStyle['--mlg-tone-danger'], 'custom properties inherited from the mask resolve on the button');
    assert.ok(buttonStyle['--mlg-accent'], 'accent variable inherited from the mask resolves on the button');
  } finally {
    runtime.dispose();
    effects[0]?.();
  }
});

test('token plaintext state clears after copy, revoke and timeout (P3-3)', { skip }, async () => {
  const realSetTimeout = globalThis.setTimeout;
  const secretTimers = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 60_000) {
      secretTimers.push(fn);
      return 0;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  const { plugin, ctx, registered, effects, runtime } = createHarness();
  plugin.apply(ctx);
  const section = registered.find((entry) => entry.options.name === 'settings.section').component;
  const render = (elements) => runtime.renderRoot(section, { close() {} }, elements);
  const findButton = (elements, texts) =>
    elements.find((element) => element.type === 'button' && texts.some((text) => (element.children ?? []).some((child) => child === text)));
  const showsPlaintext = (elements, secret) =>
    elements.some((element) => element.type === 'input' && element.props?.value === secret) || render([]).includes(secret);
  try {
    render([]);
    await flush(10);
    let elements = [];
    render(elements);
    // The first data load adds/removes siblings above the Gateway card, so the
    // card mounts on the second pass and its probe effect resolves after it.
    await flush(10);
    elements = [];
    let text = render(elements);
    await flush(10);
    elements = [];
    text = render(elements);
    // The auto token plaintext is shown once by the Gateway card.
    assert.equal(showsPlaintext(elements, 'mlg_auto_plaintext_SECRET_456'), true, 'auto token plaintext is displayed');
    let copy = findButton(elements, ['Copy', '复制']);
    assert.ok(copy, 'auto token offers a copy button');
    copy.props.onClick();
    await flush(6);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_auto_plaintext_SECRET_456'), false, 'copying clears the auto token plaintext from state');
    assert.equal(text.includes('mlg_auto_plaintext_SECRET_456'), false);
    assert.ok(text.includes('Token copied') || text.includes('令牌已复制'), 'the copied confirmation is shown after clearing');

    // Create a user token, then copy it: plaintext disappears.
    let create = findButton(elements, ['Create token', '创建令牌']);
    assert.ok(create, 'create token button exists');
    create.props.onClick();
    await flush(12);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), true, 'created token plaintext is displayed');
    copy = findButton(elements, ['Copy', '复制']);
    assert.ok(copy, 'created token offers a copy button');
    copy.props.onClick();
    await flush(6);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), false, 'copying clears the created token plaintext');
    assert.equal(text.includes('mlg_created_plaintext_SECRET_123'), false);

    // Create again, then let the auto-clear timeout fire.
    create = findButton(elements, ['Create token', '创建令牌']);
    create.props.onClick();
    await flush(12);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), true, 'created token plaintext is displayed again');
    assert.ok(secretTimers.length >= 1, 'a 60s auto-clear timer was armed');
    for (const fire of secretTimers.splice(0)) fire();
    await flush(2);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), false, 'timeout clears the created token plaintext');
    assert.equal(showsPlaintext(elements, 'mlg_auto_plaintext_SECRET_456'), false, 'timeout also clears the auto token plaintext');

    // Create again, then revoke that token: plaintext clears immediately.
    create = findButton(elements, ['Create token', '创建令牌']);
    create.props.onClick();
    await flush(12);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), true, 'created token plaintext is displayed before revoke');
    let revoke = findButton(elements, ['Revoke', '吊销']);
    assert.ok(revoke, 'revoke button exists for the active token');
    revoke.props.onClick();
    await flush(2);
    elements = [];
    render(elements);
    revoke = findButton(elements, ['Confirm revoke', '确认吊销']) ?? findButton(elements, ['Revoke', '吊销']);
    assert.ok(revoke, 'confirm revoke button exists');
    revoke.props.onClick();
    await flush(12);
    elements = [];
    text = render(elements);
    assert.equal(showsPlaintext(elements, 'mlg_created_plaintext_SECRET_123'), false, 'revoking clears the created token plaintext');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    runtime.dispose();
    effects[0]?.();
  }
});

test('an updated interaction payload with the same requestId upserts the approval card', { skip }, async () => {
  const pending = [{ ...APPROVAL_WITHOUT_ARGS }];
  const { plugin, ctx, registered, effects, runtime } = createHarness({ state: { pendingInteractions: pending } });
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    pill.props.onClick();
    await flush(10);
    elements = [];
    let text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('write_file'), 'approval card renders before the arguments arrive');
    assert.ok(text.includes('tool card in the target session') || text.includes('参数见目标会话工具卡片'));

    // The Host resolves the tool arguments asynchronously and re-pushes the
    // SAME requestId with the enriched payload.
    pending[0] = {
      ...APPROVAL_WITHOUT_ARGS,
      payload: { ...APPROVAL_WITHOUT_ARGS.payload, toolArguments: { command: 'rm -rf build' } },
    };
    // Any mutation triggers store.run → force refresh of the state snapshot.
    const stop = findByText(elements, 'Hang up') ?? findByText(elements, '挂断');
    assert.ok(stop, 'hang-up control exists');
    stop.props.onClick();
    await flush(14);
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('rm -rf build'), 'updated arguments are rendered on the same card');
    assert.ok(text.includes('Tool arguments') || text.includes('工具参数'), 'arguments block appears after the upsert');
    const approvals = elements.filter((element) => element.props?.['data-kind'] === 'approval');
    assert.equal(approvals.length, 1, 'the same requestId is upserted, not duplicated');
  } finally {
    runtime.dispose();
    effects[0]?.();
  }
});

test('disposing the plugin aborts in-flight state RPCs through AbortSignal (P3-5)', { skip }, async () => {
  let capturedSignal = null;
  let aborted = false;
  const { plugin, ctx, registered, effects, runtime } = createHarness({
    onCall: (endpoint, _payload, signal) => {
      if (endpoint !== 'state') return undefined;
      capturedSignal = signal;
      return new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          resolve({ ok: true, value: { state: 'idle' } });
        });
      });
    },
  });
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  runtime.renderRoot(overlay, undefined, []);
  await flush(3);
  try {
    assert.ok(capturedSignal, 'api.state received an AbortSignal');
    assert.equal(typeof capturedSignal.addEventListener, 'function');
    assert.equal(capturedSignal.aborted, false);
    effects[0]?.();
    await flush(3);
    assert.equal(capturedSignal.aborted, true, 'store.dispose aborts the in-flight RPC');
    assert.equal(aborted, true, 'the aborted signal reaches the RPC caller');
  } finally {
    runtime.dispose();
  }
});

test('intent approval renders fixed allow/reject (+remember) buttons and answers with fixed semantics (C1)', { skip }, async () => {
  const intentApproval = {
    requestId: 'intent_1',
    kind: 'approval',
    sessionId: 's1',
    toolName: 'dsh_change_mode',
    payload: { toolName: 'dsh_change_mode', reason: 'switch to plan mode' },
    questions: [{ id: 'intent', question: 'Allow this plan?', options: [{ label: 'Always allow' }] }],
    forwardedToMoss: false,
    createdAt: 5,
    intent: {
      kind: 'approval',
      approve: 'Approve plan',
      reject: 'Reject plan',
      remember: { approve: 'Remember approve', reject: 'Remember reject' },
      display: 'Switch to plan mode?',
      valid: true,
    },
  };
  const { plugin, ctx, calls, registered, effects, runtime } = createHarness({ state: { pendingInteractions: [intentApproval] } });
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    const pill = elements.find((element) => element.props?.className === 'mlg-pill');
    pill.props.onClick();
    await flush(10);
    elements = [];
    const text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('Switch to plan mode?'), 'intent display text is shown');
    const allow = findByText(elements, 'Allow once') ?? findByText(elements, '批准一次');
    const reject = findByText(elements, 'Reject') ?? findByText(elements, '拒绝');
    const rememberAllow = findByText(elements, 'Always allow') ?? findByText(elements, '始终允许');
    const rememberReject = findByText(elements, 'Always reject') ?? findByText(elements, '始终拒绝');
    assert.ok(allow && reject, 'intent approval shows the fixed allow/reject buttons');
    assert.ok(rememberAllow && rememberReject, 'intent.remember adds the remember buttons');
    rememberAllow.props.onClick();
    await flush(8);
    let answer = calls.find((call) => call.endpoint === 'interaction.answer' && call.payload?.requestId === 'intent_1');
    assert.deepEqual(answer.payload, { requestId: 'intent_1', kind: 'approval', outcome: 'allowed-once', remember: true });
    assert.equal(calls.some((call) => call.endpoint === 'interaction.answer' && call.payload?.kind === 'question'), false);

    // A plain intent without remember only offers allow/reject and sends the fixed outcome.
    const intentNoRemember = {
      ...intentApproval,
      requestId: 'intent_2',
      intent: { kind: 'plan-review', approve: 'a', reject: 'r', display: 'Review the plan?' },
    };
    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    // The state fixture is static; verify the second shape through a fresh harness.
    const harness2 = createHarness({ state: { pendingInteractions: [intentNoRemember] } });
    harness2.plugin.apply(harness2.ctx);
    const overlay2 = harness2.registered.find((entry) => entry.options.name === 'shell.overlay').component;
    try {
      let secondElements = [];
      harness2.runtime.renderRoot(overlay2, undefined, secondElements);
      secondElements.find((element) => element.props?.className === 'mlg-pill').props.onClick();
      await flush(10);
      secondElements = [];
      const secondText = harness2.runtime.renderRoot(overlay2, undefined, secondElements);
      assert.ok(secondText.includes('Review the plan?'));
      assert.ok(findByText(secondElements, 'Allow once') ?? findByText(secondElements, '批准一次'));
      assert.equal(findByText(secondElements, 'Always allow') ?? findByText(secondElements, '始终允许'), undefined, 'no remember buttons without intent.remember');
      const allow2 = findByText(secondElements, 'Allow once') ?? findByText(secondElements, '批准一次');
      allow2.props.onClick();
      await flush(8);
      answer = harness2.calls.find((call) => call.endpoint === 'interaction.answer' && call.payload?.requestId === 'intent_2');
      assert.deepEqual(answer.payload, { requestId: 'intent_2', kind: 'approval', outcome: 'allowed-once' });
    } finally {
      harness2.runtime.dispose();
      harness2.effects[0]?.();
    }
  } finally {
    runtime.dispose();
    effects[0]?.();
  }
});

/* -------------------------------------------------------------------------- */
/* Settings-page voice preview (voices.preview -> decode -> AudioContext)      */
/* -------------------------------------------------------------------------- */

test('settings voice preview: preview button synthesizes via voices.preview, plays in memory, toggles to stop, and resets on ended', { skip }, async () => {
  const previousAudioContext = globalThis.AudioContext;
  const contexts = [];
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.destination = { __destination: true };
      this.closed = false;
      this.resumed = 0;
      this.decoded = [];
      this.sources = [];
      contexts.push(this);
    }
    async resume() {
      this.resumed += 1;
      this.state = 'running';
    }
    async close() {
      this.closed = true;
      this.state = 'closed';
    }
    async decodeAudioData(buffer) {
      assert.ok(buffer instanceof ArrayBuffer, 'decodeAudioData receives an ArrayBuffer');
      this.decoded.push(buffer);
      return { duration: 0.75, __decoded: true };
    }
    createBufferSource() {
      const source = {
        buffer: null,
        connectedTo: null,
        started: false,
        stopped: false,
        onended: null,
        connect(destination) {
          this.connectedTo = destination;
        },
        disconnect() {},
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
      };
      this.sources.push(source);
      return source;
    }
  }
  globalThis.AudioContext = FakeAudioContext;

  const AUDIO_BYTES = Buffer.from('fake-mp3-bytes-for-preview', 'utf8');
  let previewMode = 'ok';
  const harness = createHarness({
    onCall: async (endpoint) => {
      if (endpoint !== 'voices.preview') return undefined;
      if (previewMode === 'error') {
        return { ok: false, error: { code: 'moss-concertante/invalid-moss-key', message: 'raw host detail', details: {} } };
      }
      return {
        ok: true,
        value: {
          audioBase64: AUDIO_BYTES.toString('base64'),
          mimeType: 'audio/mpeg',
          sampleRate: 24000,
          model: 'moss-tts-2.0-flash-preview',
          cached: false,
        },
      };
    },
  });
  const { plugin, ctx, calls, registered, effects, runtime } = harness;
  plugin.apply(ctx);
  const section = registered.find((entry) => entry.options.name === 'settings.section').component;
  const buttonWithLabel = (elements, labels) =>
    elements.find((element) => element.type === 'button' && (element.children ?? []).some((child) => typeof child === 'string' && labels.includes(child)));
  const PREVIEW = ['Preview', '试听'];
  const STOP = ['Stop', '停止'];

  try {
    runtime.renderRoot(section, { close() {} }, []);
    await flush(12);

    // 1. Load the voice list and select a voice.
    let elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const loadVoices = buttonWithLabel(elements, ['Load voices', '加载音色列表']);
    assert.ok(loadVoices, 'the load-voices button exists');
    loadVoices.props.onClick();
    await flush(12);
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    const voiceSelect = elements.find((element) => element.props?.id === 'mlg-voice');
    assert.ok(voiceSelect, 'the voice select exists');
    voiceSelect.props.onChange({ currentTarget: { value: 'v1' } });
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    assert.equal(elements.find((element) => element.props?.id === 'mlg-voice').props.value, 'v1', 'the selected voice is v1');

    // 2. The preview button sits next to the voice select and starts enabled with the default sentence.
    let previewButton = buttonWithLabel(elements, PREVIEW);
    assert.ok(previewButton, `a preview button is rendered next to the voice select: ${elements.filter((e) => e.type === 'button').map((e) => e.children).join(' | ')}`);
    assert.equal(previewButton.props.disabled, false);
    let previewInput = elements.find((element) => element.props?.id === 'mlg-voice-preview-text');
    assert.ok(previewInput, 'a preview text input exists');
    assert.equal(previewInput.props.value, VOICE_PREVIEW_DEFAULT_TEXT, 'default preview sentence');
    assert.equal(contexts.length, 0, 'no AudioContext is created before the user clicks preview');

    // 3. The input is limited to 100 characters (code points) and edits are local only.
    previewInput.props.onChange({ currentTarget: { value: '😀'.repeat(120) } });
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    previewInput = elements.find((element) => element.props?.id === 'mlg-voice-preview-text');
    assert.equal(Array.from(previewInput.props.value).length, 100, 'preview text is clamped to 100 characters');
    assert.equal(Array.from(previewInput.props.value).every((char) => char === '😀'), true, 'clamping does not split surrogate pairs');
    previewInput.props.onChange({ currentTarget: { value: '  自定义试听文本  ' } });
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    assert.equal(elements.find((element) => element.props?.id === 'mlg-voice-preview-text').props.value, '  自定义试听文本  ');
    assert.equal(calls.some((call) => call.endpoint === 'settings.set'), false, 'editing preview text never saves settings');

    // 4. Click preview: RPC -> base64 decode -> decodeAudioData -> buffer source started; button becomes Stop.
    previewButton = buttonWithLabel(elements, PREVIEW);
    previewButton.props.onClick();
    await flush(14);
    const previewCalls = calls.filter((call) => call.endpoint === 'voices.preview');
    assert.equal(previewCalls.length, 1, 'one voices.preview RPC');
    assert.deepEqual(previewCalls[0].payload, { voiceId: 'v1', text: '自定义试听文本' }, 'trimmed custom text is sent with the selected voice');
    assert.ok(previewCalls[0].signal instanceof AbortSignal, 'the preview RPC carries an AbortSignal');
    assert.equal(contexts.length, 1, 'one AudioContext created inside the click handler');
    const audioContext = contexts[0];
    assert.equal(audioContext.decoded.length, 1);
    const decodedBytes = new Uint8Array(audioContext.decoded[0]);
    assert.deepEqual([...decodedBytes], [...AUDIO_BYTES], 'the decoded bytes are the base64 payload returned by the Host');
    assert.equal(audioContext.sources.length, 1);
    const firstSource = audioContext.sources[0];
    assert.equal(firstSource.started, true, 'playback starts');
    assert.deepEqual(firstSource.connectedTo, audioContext.destination);
    assert.deepEqual(firstSource.buffer, { duration: 0.75, __decoded: true });

    elements = [];
    let text = runtime.renderRoot(section, { close() {} }, elements);
    let stopButton = buttonWithLabel(elements, STOP);
    assert.ok(stopButton, `while playing the preview button reads Stop: ${elements.filter((e) => e.type === 'button').map((e) => e.children).join(' | ')}`);
    assert.equal(buttonWithLabel(elements, PREVIEW), undefined, 'the Preview label is replaced while playing');
    assert.ok(!text.includes('settings.profile.voicePreview'), 'no raw dictionary key leaks');

    // 5. Clicking Stop stops the source, closes the context and restores the Preview label.
    stopButton.props.onClick();
    await flush(4);
    assert.equal(firstSource.stopped, true, 'Stop stops the buffer source');
    assert.equal(audioContext.closed, true, 'Stop closes the preview AudioContext');
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(buttonWithLabel(elements, PREVIEW), 'after Stop the button reads Preview again');

    // 6. Natural end (source.onended) also resets to idle and releases the context.
    buttonWithLabel(elements, PREVIEW).props.onClick();
    await flush(14);
    assert.equal(contexts.length, 2);
    const secondContext = contexts[1];
    const secondSource = secondContext.sources[0];
    assert.equal(secondSource.started, true);
    secondSource.onended();
    assert.equal(secondContext.closed, true, 'onended closes the preview AudioContext');
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(buttonWithLabel(elements, PREVIEW), 'after the audio ends the button reads Preview again');
    assert.equal(buttonWithLabel(elements, STOP), undefined);

    // 7. A failure surfaces the localized error banner (not the raw Host message) and does not start playback.
    previewMode = 'error';
    const sourceCountBefore = contexts.reduce((total, context) => total + context.sources.length, 0);
    buttonWithLabel(elements, PREVIEW).props.onClick();
    await flush(14);
    elements = [];
    text = runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(buttonWithLabel(elements, PREVIEW), 'after an error the button is Preview again');
    assert.ok(text.includes('MOSS API Key'), `mapped invalid-key copy is shown: ${text.slice(0, 1500)}`);
    assert.equal(text.includes('raw host detail'), false, 'the raw Host message is replaced by mapped copy');
    const afterErrorContext = contexts[contexts.length - 1];
    assert.equal(afterErrorContext.sources.length, 0, 'no playback source is created for a failed preview');
    assert.equal(afterErrorContext.closed, true, 'the unused AudioContext is closed on failure');
    assert.equal(contexts.reduce((total, context) => total + context.sources.length, 0), sourceCountBefore);

    // 8. Changing the selected voice clears the error; without AudioContext the preview explains the limitation.
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    elements.find((element) => element.props?.id === 'mlg-voice').props.onChange({ currentTarget: { value: '' } });
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    assert.equal(buttonWithLabel(elements, PREVIEW).props.disabled, true, 'preview is disabled without a selected voice');
    assert.equal(text.includes('raw host detail'), false);
    elements.find((element) => element.props?.id === 'mlg-voice').props.onChange({ currentTarget: { value: 'v1' } });
    globalThis.AudioContext = undefined;
    previewMode = 'ok';
    elements = [];
    runtime.renderRoot(section, { close() {} }, elements);
    buttonWithLabel(elements, PREVIEW).props.onClick();
    await flush(8);
    elements = [];
    text = runtime.renderRoot(section, { close() {} }, elements);
    assert.ok(text.includes('AudioContext'), `unsupported playback copy is shown: ${text.slice(0, 1500)}`);
    assert.ok(buttonWithLabel(elements, PREVIEW), 'the button stays usable after the unsupported error');
  } finally {
    runtime.dispose();
    effects[0]?.();
    if (previousAudioContext === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = previousAudioContext;
  }
});

test('pairing QR modal renders the v1 payload, clipboard fallbacks and clears on revoke/timeout; revoked tokens stay hidden', { skip }, async () => {
  const { encodeQrSvg } = await import('../qrcode.ts');
  const realSetTimeout = globalThis.setTimeout;
  const secretTimers = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 60_000) {
      secretTimers.push(fn);
      return 0;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  const realCreateElement = globalThis.document.createElement;
  const realExecCommand = globalThis.document.execCommand;
  let lastCreatedArea = null;
  const copiedTexts = [];
  globalThis.document.createElement = (tag) => {
    const element = realCreateElement(tag);
    if (tag === 'textarea') lastCreatedArea = element;
    return element;
  };
  globalThis.document.execCommand = (command) => {
    if (command === 'copy' && lastCreatedArea !== null) copiedTexts.push(lastCreatedArea.value);
    return true;
  };

  const gatewayAddresses = [
    { address: '127.0.0.1', port: 17862, family: 'IPv4' },
    { address: '100.101.102.103', port: 17862, family: 'IPv4' },
  ];
  const activeToken = { id: 'tk1', tokenHash: 'h', label: 'phone', createdAt: 1 };
  const revokedToken = { id: 'tk-old', tokenHash: 'h-old', label: 'old-revoked', createdAt: 0, revokedAt: 5 };
  const pairingRecords = [];
  let pairingCalls = 0;
  let harness;
  harness = createHarness({
    fixtures: {
      'tokens.list': { tokens: [activeToken, revokedToken] },
      'gateway.candidates': {
        candidates: [{ address: '100.101.102.103', family: 'IPv4', interface: 'tailscale0' }],
        port: 17862,
        running: true,
        addresses: gatewayAddresses,
        tailscaleEnabled: true,
        tailscaleAddress: '100.101.102.103',
        autoToken: null,
      },
    },
    onCall: (endpoint, payload) => {
      const tokens = harness.fixtures['tokens.list'].tokens;
      if (endpoint === 'pairing.qrcode') {
        pairingCalls += 1;
        const label = typeof payload?.label === 'string' && payload.label.length > 0
          ? payload.label
          : `pairing-2026-12-${String(20 + pairingCalls).padStart(2, '0')}`;
        const token = `mlg_pairing_plaintext_SECRET_${pairingCalls}`;
        const pairPayload = { v: 1, host: 'ws://100.101.102.103:17862', token, label };
        const payloadText = JSON.stringify(pairPayload);
        const record = {
          id: `tk-pair-${pairingCalls}`,
          tokenHash: `h-pair-${pairingCalls}`,
          label,
          createdAt: 10 + pairingCalls,
          expiresAt: Date.now() + 900_000,
        };
        const result = {
          payload: pairPayload,
          payloadText,
          record,
          expiresAt: record.expiresAt,
          ttlMs: 900_000,
          host: pairPayload.host,
          label,
          hostSource: 'tailscale',
          reachable: true,
          warning: null,
          gateway: { running: true, port: 17862, addresses: gatewayAddresses },
          qr: { version: 8, ecl: 'M', byteLength: Buffer.byteLength(payloadText, 'utf8'), maxBytes: 213 },
        };
        tokens.push(record);
        pairingRecords.push({ result, token });
        return { ok: true, value: result };
      }
      if (endpoint === 'tokens.revoke') {
        const index = tokens.findIndex((token) => token.id === payload?.id);
        if (index >= 0) tokens.splice(index, 1);
        return { ok: true, value: { id: payload?.id, revoked: true } };
      }
      return undefined;
    },
  });
  harness.plugin.apply(harness.ctx);
  const section = harness.registered.find((entry) => entry.options.name === 'settings.section').component;
  const render = (elements) => harness.runtime.renderRoot(section, { close() {} }, elements);
  const findButton = (elements, texts) =>
    elements.find((element) => element.type === 'button' && texts.some((text) => (element.children ?? []).some((child) => child === text)));
  const plaintextVisible = (elements, secret) =>
    elements.some((element) => (element.type === 'input' || element.type === 'textarea') && element.props?.value === secret)
    || render([]).includes(secret);
  // Inside the pairing modal the token appears as part of the read-only payload JSON textarea.
  const pairingPlaintextVisible = (elements, token) =>
    elements.some((element) => (element.type === 'input' || element.type === 'textarea')
      && typeof element.props?.value === 'string' && element.props.value.includes(token));
  try {
    render([]);
    await flush(10);
    let elements = [];
    render(elements);
    await flush(10);
    elements = [];
    let text = render(elements);
    await flush(10);
    elements = [];
    text = render(elements);

    // Active tokens are listed; a revoked record returned by an older Host is filtered out.
    assert.ok(text.includes('phone'), 'active token label is listed');
    assert.equal(text.includes('old-revoked'), false, 'revoked tokens are not rendered');
    // The gateway card shows the actually bound listener addresses (loopback + Tailscale).
    assert.ok(text.includes('ws://127.0.0.1:17862/audio'), 'loopback audio URL is shown for cross-checking');
    assert.ok(text.includes('ws://100.101.102.103:17862/audio'), 'Tailscale audio URL is shown');

    // Generate a pairing QR: owner-only RPC, fresh token, exact payload rendered locally as SVG.
    let pairingButton = findButton(elements, ['Generate pairing QR', '生成配对二维码']);
    assert.ok(pairingButton, 'pairing QR button exists');
    assert.equal(pairingButton.props.disabled, false);
    pairingButton.props.onClick();
    await flush(24);
    assert.equal(pairingCalls, 1);
    const pairingCall = harness.calls.find((call) => call.endpoint === 'pairing.qrcode');
    assert.ok(pairingCall, 'pairing.qrcode RPC was called');
    assert.deepEqual(pairingCall.payload, {}, 'empty label lets the Host pick pairing-<date>');
    elements = [];
    text = render(elements);
    const first = pairingRecords[0];
    const payloadText = first.result.payloadText;
    const expectedGeometry = encodeQrSvg(payloadText, { border: 4 });
    const mask = elements.find((element) => element.props?.className === 'mlg-modal-mask');
    assert.ok(mask, 'pairing modal is shown');
    assert.equal(mask.__portal, true, 'pairing modal uses the portal (mask variables apply)');
    const qrSvg = elements.find((element) => element.type === 'svg' && element.props?.viewBox === expectedGeometry.viewBox);
    assert.ok(qrSvg, 'inline QR SVG with the expected viewBox is rendered');
    assert.equal(qrSvg.props.width, 240);
    assert.equal(qrSvg.props.height, 240);
    assert.ok(elements.some((element) => element.type === 'path' && element.props?.d === expectedGeometry.path), 'QR path is the exact locally encoded geometry');
    assert.ok(text.includes('ws://100.101.102.103:17862'), 'pairing modal shows the Host address');
    assert.ok(text.includes('pairing-2026-12-21'), 'pairing modal shows the token label');
    assert.ok(elements.some((element) => element.type === 'textarea' && element.props?.value === payloadText), 'payload text is offered in a read-only textarea');
    assert.equal(pairingPlaintextVisible(elements, first.token), true, 'pairing plaintext is present in the one-time modal');
    assert.ok(
      text.includes('One-time pairing token created') || text.includes('已创建一次性配对令牌'),
      'creation confirmation is shown',
    );
    assert.ok(text.includes('phone can connect') || text.includes('手机可通过 Tailscale 地址连接'), 'reachable hint is shown for a bound Tailscale listener');
    // Redeem copy: scanning exchanges the one-time QR for a long-lived device token.
    assert.ok(
      text.includes('automatically redeems it for a long-lived device token') || text.includes('自动兑换为长期设备令牌'),
      'QR modal explains the automatic redeem into a long-lived device token',
    );
    assert.ok(
      text.includes('valid for 15 minutes and can be redeemed only once') || text.includes('15 分钟内有效且仅可兑换一次'),
      'QR modal states the 15-minute one-time validity',
    );
    // H-2: the modal shows the token's remaining lifetime and the token is short-lived.
    assert.ok(
      text.includes('Token valid for another') || text.includes('令牌剩余有效时间'),
      'pairing modal shows the remaining token lifetime',
    );

    // Clipboard fallback 1: copy the whole pairing payload.
    let copyPayload = findButton(elements, ['Copy pairing payload', '复制配对内容']);
    assert.ok(copyPayload, 'copy pairing payload button exists');
    copyPayload.props.onClick();
    await flush(6);
    assert.equal(copiedTexts.at(-1), payloadText, 'copying the payload writes the exact QR text');
    elements = [];
    text = render(elements);
    assert.ok(text.includes('Pairing payload copied') || text.includes('配对内容已复制'), 'payload copy confirmation is shown');

    // The pairing token is one-time and only the full payload can be redeemed; there is no
    // "copy token only" fallback that would produce a bare non-device token on Android.
    assert.equal(
      findButton(elements, ['Copy token only', '仅复制令牌']),
      undefined,
      'the pairing modal does not offer a bare pairing-token copy (bare mlg_ tokens are device tokens)',
    );
    assert.equal(elements.some((element) => element.type === 'textarea' && element.props?.value === first.token), false, 'the pairing token is never rendered as a standalone bare token field');
    assert.ok(elements.some((element) => element.props?.className === 'mlg-modal-mask'), 'modal stays open after copying so the user can also scan');

    // 60s timeout clears the pairing plaintext + modal and disarms its timer.
    assert.ok(secretTimers.length >= 1, 'a 60s auto-clear timer was armed for the pairing modal');
    for (const fire of secretTimers.splice(0)) fire();
    await flush(2);
    elements = [];
    text = render(elements);
    assert.equal(elements.some((element) => element.props?.className === 'mlg-modal-mask'), false, 'timeout closes the pairing modal');
    assert.equal(pairingPlaintextVisible(elements, first.token), false, 'timeout removes the pairing plaintext from state');
    assert.equal(text.includes(first.token), false);
    // H-2: closing the QR modal (60 s timeout here) proactively revokes the pairing token on the Host.
    assert.ok(
      harness.calls.some((call) => call.endpoint === 'tokens.revoke' && call.payload?.id === 'tk-pair-1'),
      'timeout/close revokes the pairing token instead of leaving it active until its TTL',
    );

    // A custom label is forwarded; the second pairing token is listed, then revoked.
    const labelInput = elements.find((element) => element.type === 'input' && (element.props?.['aria-label'] === 'Label' || element.props?.['aria-label'] === '备注'));
    assert.ok(labelInput, 'token label input exists');
    labelInput.props.onChange({ currentTarget: { value: '  my phone  ' } });
    elements = [];
    render(elements);
    pairingButton = findButton(elements, ['Generate pairing QR', '生成配对二维码']);
    pairingButton.props.onClick();
    await flush(24);
    assert.equal(pairingCalls, 2);
    const pairingCallsList = harness.calls.filter((call) => call.endpoint === 'pairing.qrcode');
    assert.deepEqual(pairingCallsList[1].payload, { label: 'my phone' }, 'custom label is trimmed and forwarded');
    elements = [];
    text = render(elements);
    const second = pairingRecords[1];
    assert.ok(text.includes('my phone'), 'second pairing modal shows the custom label');
    assert.equal(pairingPlaintextVisible(elements, second.token), true);
    const rows = elements.filter((element) => element.props?.className === 'mlg-list-row');
    const secondRow = rows.find((row) => JSON.stringify(row.children ?? []).includes('my phone') && JSON.stringify(row.children ?? []).includes('tk-pair-2'));
    const pairingRow = secondRow ?? rows[rows.length - 1];
    assert.ok(pairingRow, 'pairing token row is listed');
    let revoke = elements.slice(elements.indexOf(pairingRow)).find((element) => element.type === 'button' && (element.children ?? []).some((child) => child === 'Revoke' || child === '吊销'));
    assert.ok(revoke, 'revoke button exists for the pairing token');
    revoke.props.onClick();
    await flush(2);
    elements = [];
    render(elements);
    const armedRow = elements.filter((element) => element.props?.className === 'mlg-list-row').find((row) => JSON.stringify(row.children ?? []).includes('Revoke') || JSON.stringify(row.children ?? []).includes('吊销'));
    const confirm = elements.slice(elements.indexOf(armedRow)).find((element) => element.type === 'button' && (element.children ?? []).some((child) => child === 'Confirm revoke' || child === '确认吊销'));
    assert.ok(confirm, 'confirm revoke button appears');
    confirm.props.onClick();
    await flush(16);
    elements = [];
    text = render(elements);
    const revokedCall = harness.calls.find((call) => call.endpoint === 'tokens.revoke' && call.payload?.id === 'tk-pair-2');
    assert.ok(revokedCall, 'revoke RPC targets the pairing token');
    assert.equal(elements.some((element) => element.props?.className === 'mlg-modal-mask'), false, 'revoking clears the pairing modal');
    assert.equal(pairingPlaintextVisible(elements, second.token), false, 'revoking clears the pairing plaintext from state');
    assert.equal(text.includes(second.token), false);
    assert.equal(text.includes('my phone'), false, 'revoked pairing token disappears from the active list');
    assert.ok(
      text.includes('is no longer active (redeemed, revoked or expired); the QR code and plaintext were cleared')
        || text.includes('已失效（已兑换、已吊销或已过期），二维码与明文已清除'),
      'revocation notice is shown',
    );
    assert.ok(text.includes('phone'), 'unrelated active token stays listed');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.document.createElement = realCreateElement;
    globalThis.document.execCommand = realExecCommand;
    harness.runtime.dispose();
    harness.effects[0]?.();
  }
});

/* -------------------------------------------------------------------------- */
/* Settings-page voice dropdown: names instead of bare ids                     */
/* -------------------------------------------------------------------------- */

test('voice dropdown names loaded voices and never shows a bare UUID for the selection', { skip }, async () => {
  const SAVED_ID = '9f8e7d6c-5b4a-4321-8fed-cba987654321';
  const NAMELESS_ID = 'abcdef12-3456-7890-abcd-ef1234567890';
  // The harness runs the real translator; which dictionary it picks depends on
  // the runtime's navigator.language, so both are accepted.
  const COPY = {
    zh: { default: '官方默认音色', pending: '加载音色列表后显示名称', custom: (id) => `自定义音色（${id}）`, empty: '未获取到音色' },
    en: { default: 'Official default voice', pending: 'Load the voice list to show names', custom: (id) => `Custom voice (${id})`, empty: 'No voice returned' },
  };
  const settingsWith = (voiceId) => ({
    settings: { ...SETTINGS, profile: { ...PROFILE, voiceId } },
    summarizerCloudConsent: false,
    currentTarget: 's1',
    callActive: true,
    defaults: SETTINGS,
    profileLimits: PROFILE_LIMITS,
  });
  const open = async (fixtures) => {
    const harness = createHarness({ fixtures });
    harness.plugin.apply(harness.ctx);
    const section = harness.registered.find((entry) => entry.options.name === 'settings.section').component;
    const render = (elements) => harness.runtime.renderRoot(section, { close() {} }, elements);
    const select = (elements) => elements.find((element) => element.props?.id === 'mlg-voice');
    const rows = (elements) => (select(elements).children ?? []).map((option) => ({ value: option.props.value, text: (option.children ?? []).join('') }));
    const loadButton = (elements) =>
      elements.find((element) => element.type === 'button' && (element.children ?? []).some((child) => child === 'Load voices' || child === '加载音色列表'));
    render([]);
    await flush(12);
    render([]);
    await flush(2);
    let elements = [];
    render(elements);
    const language = rows(elements)[0].text === COPY.zh.default ? 'zh' : 'en';
    assert.ok([COPY.zh.default, COPY.en.default].includes(rows(elements)[0].text), `the default row is localized: ${rows(elements)[0].text}`);
    return { harness, render, select, rows, loadButton, copy: COPY[language] };
  };

  // 1. A saved voice id with the list not loaded yet: placeholder row, no bare UUID.
  const first = await open({
    'settings.get': settingsWith(SAVED_ID),
    'voices.list': {
      data: [{ id: 'v1', name: 'Voice One' }, { id: 'v2', name: '温柔女声' }, { id: NAMELESS_ID, name: NAMELESS_ID }],
      has_more: false,
      next_cursor: null,
    },
  });
  try {
    let elements = [];
    let text = first.render(elements);
    assert.ok(first.select(elements), 'the voice select exists');
    assert.equal(first.select(elements).props.value, SAVED_ID, 'the saved voice stays selected');
    assert.deepEqual(first.rows(elements), [
      { value: '', text: first.copy.default },
      { value: SAVED_ID, text: first.copy.pending },
    ]);
    assert.equal(text.includes(SAVED_ID), false, 'the bare UUID is not rendered before the list is loaded');
    assert.equal(text.includes(COPY.zh.empty) || text.includes(COPY.en.empty), false, 'an unloaded list is not reported as empty');

    // 2. After loading: listed voices are named (a nameless one falls back to its short id)
    //    and the saved selection that is not in the list reads "custom voice (short id)".
    const load = first.loadButton(elements);
    assert.ok(load, 'the load-voices button exists');
    load.props.onClick();
    await flush(12);
    assert.ok(first.harness.calls.some((call) => call.endpoint === 'voices.list'), 'voices.list was called');
    elements = [];
    text = first.render(elements);
    assert.deepEqual(first.rows(elements), [
      { value: '', text: first.copy.default },
      { value: 'v1', text: 'Voice One' },
      { value: 'v2', text: '温柔女声' },
      { value: NAMELESS_ID, text: 'abcdef12' },
      { value: SAVED_ID, text: first.copy.custom('9f8e7d6c') },
    ]);
    assert.equal(first.select(elements).props.value, SAVED_ID);
    assert.equal(text.includes(SAVED_ID), false, 'no bare UUID after loading');
    assert.equal(text.includes(NAMELESS_ID), false, 'a nameless voice shows its short id only');

    // 3. Picking a listed voice selects its id while the row keeps the name.
    first.select(elements).props.onChange({ currentTarget: { value: 'v1' } });
    elements = [];
    text = first.render(elements);
    assert.equal(first.select(elements).props.value, 'v1');
    assert.deepEqual(first.rows(elements).map((row) => row.value), ['', 'v1', 'v2', NAMELESS_ID]);
    assert.ok(text.includes('Voice One'));

    // 4. Back to the official default: the custom row disappears.
    first.select(elements).props.onChange({ currentTarget: { value: '' } });
    elements = [];
    text = first.render(elements);
    assert.equal(first.select(elements).props.value, '');
    assert.deepEqual(first.rows(elements).map((row) => row.value), ['', 'v1', 'v2', NAMELESS_ID]);
    assert.ok(text.includes(first.copy.default));
  } finally {
    first.harness.runtime.dispose();
    first.harness.effects[0]?.();
  }

  // 5. A loaded but empty list: the saved id is a custom voice and the empty-list hint shows.
  const second = await open({
    'settings.get': settingsWith(SAVED_ID),
    'voices.list': { data: [], has_more: false, next_cursor: null },
  });
  try {
    let elements = [];
    second.render(elements);
    second.loadButton(elements).props.onClick();
    await flush(12);
    elements = [];
    const text = second.render(elements);
    assert.deepEqual(second.rows(elements), [
      { value: '', text: second.copy.default },
      { value: SAVED_ID, text: second.copy.custom('9f8e7d6c') },
    ]);
    assert.ok(text.includes(second.copy.empty), 'an empty loaded list is reported');
    assert.equal(text.includes(SAVED_ID), false);
  } finally {
    second.harness.runtime.dispose();
    second.harness.effects[0]?.();
  }
});

/* -------------------------------------------------------------------------- */
/* Live-call media parameters: editable, with "follow the service default"     */
/* -------------------------------------------------------------------------- */

test('live-call media parameters: follow the service default, edit within Host-reported ranges, save numbers or null', { skip }, async () => {
  const KEYS = ['speechRate', 'volumeDb', 'deliveryLeadMs'];
  const open = async (profileLimits = PROFILE_LIMITS, profile = PROFILE) => {
    const harness = createHarness({
      fixtures: {
        'settings.get': {
          settings: { ...SETTINGS, profile },
          summarizerCloudConsent: false,
          currentTarget: 's1',
          callActive: true,
          defaults: SETTINGS,
          profileLimits,
        },
      },
    });
    harness.plugin.apply(harness.ctx);
    const section = harness.registered.find((entry) => entry.options.name === 'settings.section').component;
    const render = (elements) => harness.runtime.renderRoot(section, { close() {} }, elements);
    render([]);
    await flush(12);
    render([]);
    await flush(2);
    const byId = (elements, id) => elements.find((element) => element.props?.id === id);
    const follow = (elements, key) => byId(elements, `mlg-${key}-follow`);
    const save = (elements) => findByText(elements, 'Save voice profile') ?? findByText(elements, '保存个性化配置');
    const saved = () => harness.calls.filter((call) => call.endpoint === 'settings.set').at(-1);
    return { harness, render, byId, follow, save, saved };
  };

  // 1. Everything follows the service default: no stale "not supported" copy, scope explained, controls disabled.
  const first = await open();
  try {
    let elements = [];
    let text = first.render(elements);
    for (const stale of ['服务端暂不支持', 'M0 实测被拒', 'does not support this yet', 'rejected in the M0 probe', 'settings.profile.unsupported']) {
      assert.equal(text.includes(stale), false, `stale copy is gone: ${stale}`);
    }
    assert.equal(text.includes('settings.profile.'), false, 'no raw dictionary key leaks');
    assert.ok(text.includes('Applies to live calls only') || text.includes('仅作用于实时通话'), 'the live-call-only scope is explained');
    assert.ok(text.includes('re-applied automatically after a reconnect') || text.includes('重连后会自动重新应用'), 'the reconnect re-apply is explained');
    for (const key of KEYS) {
      const control = first.byId(elements, `mlg-${key}`);
      const toggle = first.follow(elements, key);
      assert.ok(toggle, `${key} has a "follow the service default" switch`);
      assert.equal(toggle.props.role, 'switch');
      assert.equal(toggle.props['aria-checked'], true, `${key} starts on the service default`);
      assert.ok(control && control.props.disabled === true, `${key} control is disabled while following`);
    }
    assert.equal(elements.some((element) => element.props?.type === 'range'), false, 'no slider is rendered while following');
    assert.equal(elements.some((element) => element.props?.type === 'number' && String(element.props?.id).startsWith('mlg-deliveryLead')), false);
    assert.ok(text.includes('Service default') || text.includes('服务端默认'), 'the disabled control shows the service default');

    // 2. Turning a switch off reveals the control, seeded with the Host-reported default and range.
    for (const key of KEYS) first.follow(elements, key).props.onClick();
    elements = [];
    text = first.render(elements);
    for (const key of KEYS) assert.equal(first.follow(elements, key).props['aria-checked'], false, `${key} no longer follows`);
    const speed = first.byId(elements, 'mlg-speechRate');
    const volume = first.byId(elements, 'mlg-volumeDb');
    const lead = first.byId(elements, 'mlg-deliveryLeadMs');
    assert.equal(speed.props.type, 'range');
    assert.deepEqual([speed.props.min, speed.props.max, speed.props.step, speed.props.value], [0.5, 1.5, 0.05, 1], 'speech rate slider uses profileLimits');
    assert.equal(volume.props.type, 'range');
    assert.deepEqual([volume.props.min, volume.props.max, volume.props.step, volume.props.value], [-20, 16, 1, 0], 'volume slider is in dB and uses profileLimits');
    assert.equal(lead.props.type, 'number');
    assert.deepEqual([lead.props.min, lead.props.max, lead.props.step, lead.props.value], [300, 10000, 100, '2000'], 'audio lead is a number input in ms');

    // 3. Editing shows the value with its unit; a value outside the range is clamped on the slider.
    speed.props.onChange({ currentTarget: { value: '1.2' } });
    volume.props.onChange({ currentTarget: { value: '-3' } });
    lead.props.onChange({ currentTarget: { value: '800' } });
    elements = [];
    text = first.render(elements);
    assert.equal(first.byId(elements, 'mlg-speechRate').props.value, 1.2);
    assert.equal(first.byId(elements, 'mlg-speechRate').props['aria-valuetext'], '1.20');
    assert.ok(text.includes('1.20'), 'the speech rate read-out is rendered');
    assert.equal(first.byId(elements, 'mlg-volumeDb').props.value, -3);
    assert.ok(text.includes('-3 dB'), 'the volume read-out carries the dB unit');
    assert.equal(first.byId(elements, 'mlg-deliveryLeadMs').props.value, '800');
    first.byId(elements, 'mlg-speechRate').props.onChange({ currentTarget: { value: '9' } });
    elements = [];
    first.render(elements);
    assert.equal(first.byId(elements, 'mlg-speechRate').props.value, 1.5, 'a slider value is clamped to the Host maximum');

    // 4. An out-of-range or non-numeric audio lead blocks the save (the service rejects the whole request otherwise).
    const before = first.harness.calls.filter((call) => call.endpoint === 'settings.set').length;
    for (const invalid of ['100', '']) {
      first.byId(elements, 'mlg-deliveryLeadMs').props.onChange({ currentTarget: { value: invalid } });
      elements = [];
      text = first.render(elements);
      assert.ok(
        text.includes('must be between 300 and 10000') || text.includes('必须在 300..10000 之间'),
        `an invalid audio lead (${JSON.stringify(invalid)}) is reported: ${text.slice(-600)}`,
      );
      first.save(elements).props.onClick();
      await flush(6);
      assert.equal(first.harness.calls.filter((call) => call.endpoint === 'settings.set').length, before, `saving ${JSON.stringify(invalid)} is blocked`);
    }

    // 5. Saving sends the three numbers as they are (and never the legacy linear volume).
    first.byId(elements, 'mlg-deliveryLeadMs').props.onChange({ currentTarget: { value: '800' } });
    elements = [];
    first.render(elements);
    first.save(elements).props.onClick();
    await flush(6);
    const explicit = first.saved();
    assert.ok(explicit, 'saving goes through settings.set');
    const explicitProfile = explicit.payload.settings.profile;
    assert.equal(explicitProfile.speechRate, 1.5);
    assert.equal(explicitProfile.volumeDb, -3);
    assert.equal(explicitProfile.deliveryLeadMs, 800);
    assert.equal('volume' in explicitProfile, false, 'the legacy linear volume is never submitted');

    // 6. Back on "follow the service default": null is submitted as is and the controls are disabled again.
    for (const key of KEYS) first.follow(elements, key).props.onClick();
    elements = [];
    first.render(elements);
    for (const key of KEYS) assert.equal(first.byId(elements, `mlg-${key}`).props.disabled, true);
    first.save(elements).props.onClick();
    await flush(6);
    const followed = first.saved().payload.settings.profile;
    assert.equal(followed.speechRate, null);
    assert.equal(followed.volumeDb, null);
    assert.equal(followed.deliveryLeadMs, null);
    assert.equal('volume' in followed, false);
  } finally {
    first.harness.runtime.dispose();
    first.harness.effects[0]?.();
  }

  // 7. Ranges are read from profileLimits, never hard-coded: other bounds and no `default`.
  const second = await open(
    {
      ...PROFILE_LIMITS,
      speechRate: { min: 0.8, max: 1.2, default: 0.9 },
      volumeDb: { min: -6, max: 6 },
      deliveryLeadMs: { min: 500, max: 1500 },
    },
    { ...PROFILE, speechRate: 1.1 },
  );
  try {
    let elements = [];
    second.render(elements);
    const speed = second.byId(elements, 'mlg-speechRate');
    assert.deepEqual([speed.props.min, speed.props.max, speed.props.step, speed.props.value], [0.8, 1.2, 0.05, 1.1]);
    assert.equal(second.follow(elements, 'volumeDb').props['aria-checked'], true, 'a saved null stays on the service default');
    second.follow(elements, 'volumeDb').props.onClick();
    second.follow(elements, 'deliveryLeadMs').props.onClick();
    elements = [];
    second.render(elements);
    assert.equal(second.byId(elements, 'mlg-volumeDb').props.value, 0, 'without a Host default the slider starts at the midpoint');
    assert.equal(second.byId(elements, 'mlg-deliveryLeadMs').props.value, '1000', 'without a Host default the input starts at the midpoint');
  } finally {
    second.harness.runtime.dispose();
    second.harness.effects[0]?.();
  }

  // 8. Saved values outside the Host range are clamped; without a Host-reported range nothing can be edited.
  const third = await open({ ...PROFILE_LIMITS, volumeDb: undefined }, { ...PROFILE, speechRate: 9, deliveryLeadMs: 9 });
  try {
    const elements = [];
    const text = third.render(elements);
    assert.equal(third.byId(elements, 'mlg-speechRate').props.value, 1.5, 'a saved value above the range is clamped');
    assert.equal(third.byId(elements, 'mlg-deliveryLeadMs').props.value, '300', 'a saved value below the range is clamped');
    const toggle = third.follow(elements, 'volumeDb');
    assert.equal(toggle.props.disabled, true, 'no range means no editing');
    assert.equal(toggle.props['aria-checked'], true);
    assert.ok(text.includes('did not report an adjustable range') || text.includes('未提供可调范围'));
    assert.equal(third.byId(elements, 'mlg-volumeDb'), undefined, 'no control is rendered without a range');
    toggle.props.onClick();
    const after = [];
    third.render(after);
    assert.equal(third.follow(after, 'volumeDb').props['aria-checked'], true, 'the switch stays on the service default');
  } finally {
    third.harness.runtime.dispose();
    third.harness.effects[0]?.();
  }
});

/* -------------------------------------------------------------------------- */
/* Pairing redeem flow: device tokens vs one-time pairing tickets              */
/* -------------------------------------------------------------------------- */

test('redeem flow smoke: token list shows kinds/last-used, hides consumed pairing tickets, and a phone redeem never gets the new device token revoked', { skip }, async () => {
  const realSetTimeout = globalThis.setTimeout;
  const secretTimers = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 60_000) {
      secretTimers.push(fn);
      return 0;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  const now = Date.now();
  const gatewayAddresses = [
    { address: '127.0.0.1', port: 17862, family: 'IPv4' },
    { address: '100.101.102.103', port: 17862, family: 'IPv4' },
  ];
  const records = {
    device: { id: 'dev-1', tokenHash: 'h-dev-1', label: 'my phone', createdAt: now - 3_600_000, kind: 'device', lastUsedAt: now - 60_000 },
    legacy: { id: 'legacy-1', tokenHash: 'h-legacy', label: 'old laptop', createdAt: now - 7_200_000 }, // no kind → device
    pairing: { id: 'pair-live', tokenHash: 'h-pair-live', label: 'pending phone', createdAt: now - 10_000, kind: 'pairing', expiresAt: now + 900_000 },
    consumed: { id: 'pair-dead', tokenHash: 'h-pair-dead', label: 'already redeemed', createdAt: now - 20_000, kind: 'pairing', expiresAt: now + 900_000, consumedAt: now - 5_000, revokedAt: now - 5_000 },
    consumedOnly: { id: 'pair-consumed', tokenHash: 'h-pair-consumed', label: 'consumed only', createdAt: now - 20_000, kind: 'pairing', expiresAt: now + 900_000, consumedAt: now - 2_000 },
    expired: { id: 'pair-old', tokenHash: 'h-pair-old', label: 'expired phone', createdAt: now - 1_000_000, kind: 'pairing', expiresAt: now - 1_000 },
    revokedDevice: { id: 'dev-dead', tokenHash: 'h-dev-dead', label: 'revoked phone', createdAt: now - 1_000_000, kind: 'device', revokedAt: now - 500 },
  };
  const pairingMint = { seq: 0 };
  const redeemedDevices = [];
  let harness;
  harness = createHarness({
    fixtures: {
      'tokens.list': {
        tokens: [records.device, records.legacy, records.pairing, records.consumed, records.consumedOnly, records.expired, records.revokedDevice],
      },
    },
    onCall: (endpoint, payload) => {
      const tokens = harness.fixtures['tokens.list'].tokens;
      if (endpoint === 'pairing.qrcode') {
        pairingMint.seq += 1;
        const n = pairingMint.seq;
        const label = typeof payload?.label === 'string' && payload.label.length > 0
          ? payload.label
          : `pairing-2026-12-${String(20 + n).padStart(2, '0')}`;
        const pairPayload = { v: 1, host: 'ws://100.101.102.103:17862', token: `mlg_qr_pairing_SECRET_${n}`, label };
        const payloadText = JSON.stringify(pairPayload);
        const record = {
          id: `tk-qr-${n}`,
          tokenHash: `h-qr-${n}`,
          label,
          createdAt: now,
          kind: 'pairing',
          expiresAt: now + 900_000,
        };
        tokens.push(record);
        return {
          ok: true,
          value: {
            payload: pairPayload,
            payloadText,
            record,
            expiresAt: record.expiresAt,
            ttlMs: 900_000,
            redeemHint: '扫码后手机将自动兑换为设备令牌',
            host: pairPayload.host,
            label,
            hostSource: 'tailscale',
            reachable: true,
            warning: null,
            gateway: { running: true, port: 17862, addresses: gatewayAddresses },
            qr: { version: 8, ecl: 'M', byteLength: Buffer.byteLength(payloadText, 'utf8'), maxBytes: 213 },
          },
        };
      }
      if (endpoint === 'tokens.revoke') {
        const index = tokens.findIndex((token) => token.id === payload?.id);
        if (index >= 0) tokens.splice(index, 1);
        return { ok: true, value: { id: payload?.id, revoked: true } };
      }
      return undefined;
    },
  });
  harness.plugin.apply(harness.ctx);
  const section = harness.registered.find((entry) => entry.options.name === 'settings.section').component;
  const render = (elements) => harness.runtime.renderRoot(section, { close() {} }, elements);
  const findButton = (elements, texts) =>
    elements.find((element) => element.type === 'button' && texts.some((text) => (element.children ?? []).some((child) => child === text)));
  const listRows = (elements) => elements.filter((element) => element.props?.className === 'mlg-list-row' && typeof element.props?.['data-token-id'] === 'string');
  const rowIds = (elements) => listRows(elements).map((row) => row.props['data-token-id']);
  const rowWithId = (elements, id) => listRows(elements).find((row) => row.props['data-token-id'] === id);
  const hasCopy = (text, en, zh) => text.includes(en) || text.includes(zh);

  // Simulates the phone calling POST /pairing/redeem: the Host consumes the old pairing
  // record (same id, consumedAt + revokedAt) and appends a NEW device record with a NEW id.
  const simulatePhoneRedeem = (pairingId) => {
    const tokens = harness.fixtures['tokens.list'].tokens;
    const index = tokens.findIndex((token) => token.id === pairingId);
    assert.ok(index >= 0, `pairing record ${pairingId} is present before the phone redeems it`);
    const old = tokens[index];
    assert.equal(old.kind, 'pairing');
    const n = redeemedDevices.length + 1;
    const consumed = { ...old, consumedAt: now + 1_000, revokedAt: now + 1_000 };
    const device = {
      id: `dev-redeemed-${n}`,
      tokenHash: `h-dev-redeemed-${n}`,
      label: old.label,
      createdAt: now + 1_000,
      kind: 'device',
    };
    // A real tokens.list RPC returns a fresh array: keep the previously loaded snapshot
    // (which still lists the pairing ticket as active) untouched until the next reload.
    const next = tokens.slice();
    next.splice(index, 1, consumed, device);
    harness.fixtures['tokens.list'] = { tokens: next };
    redeemedDevices.push(device);
    return device;
  };

  try {
    render([]);
    await flush(10);
    let elements = [];
    render(elements);
    await flush(10);
    elements = [];
    let text = render(elements);
    await flush(10);
    elements = [];
    text = render(elements);

    // 1. Device tokens (incl. legacy records without `kind`) and live pairing tickets are listed.
    assert.deepEqual(rowIds(elements), ['dev-1', 'legacy-1', 'pair-live'], 'only active device/pairing tokens are listed');
    assert.equal(text.includes('already redeemed'), false, 'a consumed pairing token with revokedAt is hidden');
    assert.equal(text.includes('consumed only'), false, 'a consumed pairing token is hidden even without revokedAt');
    assert.equal(text.includes('expired phone'), false, 'an expired pairing token is hidden even if a Host returns it');
    assert.equal(text.includes('revoked phone'), false, 'a revoked device token is hidden');

    const deviceRow = JSON.stringify(rowWithId(elements, 'dev-1'));
    assert.ok(hasCopy(deviceRow, 'Device token', '设备令牌'), 'device token row shows its kind');
    assert.ok(hasCopy(deviceRow, 'Created ', '创建于'), 'device token row shows creation time');
    assert.ok(hasCopy(deviceRow, 'Last used ', '最后使用于'), 'device token row shows last-used time when the Host returns lastUsedAt');
    const legacyRow = JSON.stringify(rowWithId(elements, 'legacy-1'));
    assert.ok(hasCopy(legacyRow, 'Device token', '设备令牌'), 'legacy tokens without kind are shown as device tokens');
    assert.ok(hasCopy(legacyRow, 'Created ', '创建于'), 'legacy token row shows creation time');
    assert.equal(hasCopy(legacyRow, 'Last used ', '最后使用于'), false, 'no last-used line when the Host does not report it');
    const pairingRow = JSON.stringify(rowWithId(elements, 'pair-live'));
    assert.ok(hasCopy(pairingRow, 'Pairing token', '配对令牌'), 'pairing ticket row shows its kind');
    assert.ok(hasCopy(pairingRow, 'Expires ', '有效期至'), 'pairing ticket row shows its expiry');
    assert.ok(hasCopy(pairingRow, 'Created ', '创建于'), 'pairing ticket row shows creation time');

    // 2. Device tokens are individually revocable from the desktop list.
    const rowsBefore = listRows(elements);
    let revoke = elements.slice(elements.indexOf(rowWithId(elements, 'dev-1'))).find((element) => element.type === 'button' && (element.children ?? []).some((child) => child === 'Revoke' || child === '吊销'));
    assert.ok(revoke, 'revoke button exists for the device token');
    revoke.props.onClick();
    await flush(2);
    elements = [];
    render(elements);
    const armedRow = listRows(elements).find((row) => JSON.stringify(row.children ?? []).includes('Confirm revoke') || JSON.stringify(row.children ?? []).includes('确认吊销'));
    assert.ok(armedRow, 'confirm revoke is armed for the device token');
    assert.equal(armedRow.props['data-token-id'], 'dev-1');
    const confirm = elements.slice(elements.indexOf(armedRow)).find((element) => element.type === 'button' && (element.children ?? []).some((child) => child === 'Confirm revoke' || child === '确认吊销'));
    assert.ok(confirm, 'confirm revoke button appears');
    confirm.props.onClick();
    await flush(16);
    elements = [];
    text = render(elements);
    assert.ok(rowsBefore.length === 3, 'three active tokens were listed before revoking');
    assert.ok(harness.calls.some((call) => call.endpoint === 'tokens.revoke' && call.payload?.id === 'dev-1'), 'tokens.revoke targets the device token id');
    assert.equal(text.includes('my phone'), false, 'the revoked device token disappears');
    assert.deepEqual(rowIds(elements), ['legacy-1', 'pair-live'], 'other tokens stay listed after revoking one device token');

    // 3. Mint a pairing QR; the modal explains automatic redemption and one-time 15-minute validity.
    let pairingButton = findButton(elements, ['Generate pairing QR', '生成配对二维码']);
    assert.ok(pairingButton, 'pairing QR button exists');
    pairingButton.props.onClick();
    await flush(24);
    assert.equal(pairingMint.seq, 1);
    elements = [];
    text = render(elements);
    assert.ok(elements.some((element) => element.props?.className === 'mlg-modal-mask'), 'pairing modal is shown');
    assert.ok(hasCopy(text, 'automatically redeems it for a long-lived device token', '自动兑换为长期设备令牌'), 'modal explains the automatic device-token redeem');
    assert.ok(hasCopy(text, 'valid for 15 minutes and can be redeemed only once', '15 分钟内有效且仅可兑换一次'), 'modal states the 15-minute one-time validity');
    assert.ok(hasCopy(text, 'immediately calls the Host redeem endpoint', '立即调用 Host 兑换接口'), 'modal explains the phone redeems immediately after scanning');
    assert.equal(findButton(elements, ['Copy token only', '仅复制令牌']), undefined, 'no bare pairing-token copy in the QR modal');
    assert.ok(text.includes('pairing-2026-12-21'), 'the minted pairing ticket is listed');

    // 4. The phone scans + redeems: Host marks the pairing ticket consumed and adds a new
    //    device record (new id, same label). Closing the dialog afterwards must only touch
    //    the old pairing id and must never revoke the freshly redeemed device token.
    const redeemed = simulatePhoneRedeem('tk-qr-1');
    assert.notEqual(redeemed.id, 'tk-qr-1', 'the device token is a new record with a new id');
    const close = findButton(elements, ['Close', '关闭']);
    assert.ok(close, 'QR modal close button exists');
    close.props.onClick();
    await flush(2);
    elements = [];
    render(elements); // commits the closed modal and runs the effect cleanup (revoke + reload)
    await flush(24);
    elements = [];
    text = render(elements);
    assert.equal(elements.some((element) => element.props?.className === 'mlg-modal-mask'), false, 'closing the modal clears the QR plaintext');
    assert.equal(text.includes('mlg_qr_pairing_SECRET_1'), false, 'the pairing token plaintext is gone after closing');
    assert.equal(pairingPlaintextLike(elements, 'mlg_qr_pairing_SECRET_1'), false, 'the pairing plaintext is not present in any field');
    const revokeIds = harness.calls.filter((call) => call.endpoint === 'tokens.revoke').map((call) => call.payload?.id);
    assert.ok(revokeIds.includes('tk-qr-1'), 'closing after redemption only revokes the old pairing ticket id');
    assert.equal(revokeIds.includes(redeemed.id), false, 'closing the dialog never revokes the freshly redeemed device token');
    assert.deepEqual(rowIds(elements), ['legacy-1', 'pair-live', redeemed.id], 'the redeemed device token replaces the consumed pairing ticket in the list');
    assert.equal(rowWithId(elements, redeemed.id).props['data-token-kind'], 'device', 'the redeemed record is shown as a device token');
    const redeemedRow = JSON.stringify(rowWithId(elements, redeemed.id));
    assert.ok(hasCopy(redeemedRow, 'Device token', '设备令牌'), 'redeemed record shows the device token kind');
    assert.ok(text.includes('pairing-2026-12-21'), 'redeemed device token keeps the pairing label');
    assert.equal(text.includes('already redeemed'), false, 'the consumed pairing record is hidden after the reload');

    // 5. An unredeemed QR still auto-revokes after 60 s; existing device tokens are untouched.
    elements = [];
    render(elements);
    pairingButton = findButton(elements, ['Generate pairing QR', '生成配对二维码']);
    pairingButton.props.onClick();
    await flush(24);
    elements = [];
    text = render(elements);
    assert.equal(pairingMint.seq, 2);
    assert.ok(elements.some((element) => element.props?.className === 'mlg-modal-mask'), 'second pairing modal is shown');
    assert.ok(secretTimers.length >= 1, 'the 60 s auto-clear timer is armed');
    for (const fire of secretTimers.splice(0)) fire();
    await flush(24);
    elements = [];
    text = render(elements);
    assert.equal(elements.some((element) => element.props?.className === 'mlg-modal-mask'), false, 'timeout closes the pairing modal');
    assert.equal(text.includes('mlg_qr_pairing_SECRET_2'), false, 'timeout removes the QR plaintext');
    assert.ok(harness.calls.some((call) => call.endpoint === 'tokens.revoke' && call.payload?.id === 'tk-qr-2'), 'timeout revokes the unredeemed pairing token');
    assert.equal(harness.calls.some((call) => call.endpoint === 'tokens.revoke' && redeemedDevices.some((device) => device.id === call.payload?.id)), false, 'no pairing cleanup ever revokes a redeemed device token');
    assert.deepEqual(rowIds(elements), ['legacy-1', 'pair-live', redeemed.id], 'device tokens stay listed after the pairing timeout');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    harness.runtime.dispose();
    harness.effects[0]?.();
  }
});

/** True when any rendered input/textarea holds the given plaintext. */
function pairingPlaintextLike(elements, secret) {
  return elements.some((element) => (element.type === 'input' || element.type === 'textarea')
    && typeof element.props?.value === 'string' && element.props.value.includes(secret));
}

/* -------------------------------------------------------------------------- */
/* Per-connection mute + AEC verification (built bundle, real overlay)          */
/* -------------------------------------------------------------------------- */

test('overlay: per-device mute uses its own audio WS mute frame (not RPC call.mute) and warns when echo cancellation is not applied', { skip }, async () => {
  const saved = {
    WebSocket: Object.getOwnPropertyDescriptor(globalThis, 'WebSocket'),
    AudioContext: Object.getOwnPropertyDescriptor(globalThis, 'AudioContext'),
    AudioWorkletNode: Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  const sockets = [];
  const applyCalls = [];
  const trackSettings = { echoCancellation: false, noiseSuppression: true, autoGainControl: true, sampleRate: 48000, channelCount: 1 };
  const track = {
    readyState: 'live',
    stop() { this.readyState = 'ended'; },
    getSettings() { return { ...trackSettings }; },
    // The device refuses to turn echo cancellation on: the client must keep
    // capturing but surface the verification failure in the UI.
    async applyConstraints(constraints) { applyCalls.push(constraints); },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  class FakeAudioContext {
    constructor() {
      this.destination = {};
      this.state = 'suspended';
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBufferSource() { return { onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }; }
  }
  class FakeWorkletNode {
    constructor() { this.port = { onmessage: null, postMessage() {} }; }
    connect() {}
    disconnect() {}
  }
  class FakeSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      this.onclose = null;
      sockets.push(this);
      // Real browser sockets fire open asynchronously after handlers attach.
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      }, 0);
    }
    send(data) { this.sent.push(JSON.parse(String(data))); }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    deliver(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    muteFrames() { return this.sent.filter((frame) => frame.type === 'mute'); }
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeWorkletNode;
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => stream }, language: 'en-US' },
    configurable: true,
    writable: true,
  });

  const harness = createHarness({
    fixtures: {
      'audio.ticket': { ticket: 'bundle-ticket', expiresAt: Date.now() + 60_000, ttlMs: 60_000, port: 17862, running: true, path: '/audio', loopbackOnly: true },
      'call.mute': { muted: true },
    },
  });
  const { plugin, ctx, registered, effects, runtime, calls } = harness;
  plugin.apply(ctx);
  const overlay = registered.find((entry) => entry.options.name === 'shell.overlay').component;
  const waitFor = async (predicate, label) => {
    for (let index = 0; index < 400; index += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timeout waiting for ${label} (sockets=${sockets.length} ready=${sockets.map((s) => s.readyState).join(',')} apply=${applyCalls.length} calls=${calls.map((c) => c.endpoint).join(',')})`);
  };
  try {
    let elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    // Open the panel so the controls and audio slot are rendered.
    elements.find((element) => element.props?.className === 'mlg-pill').props.onClick();
    await flush(10);
    // The stub store subscription does not schedule renders: re-render once
    // the polled state is ready so the live-call audio effect actually runs.
    elements = [];
    runtime.renderRoot(overlay, undefined, elements);
    await flush(10);
    await waitFor(() => sockets.length === 1 && sockets[0].readyState === 1 && applyCalls.length === 1, 'audio client active + AEC retried');
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Socket open: no mute frame at all (never muted:false overwriting others).
    assert.deepEqual(sockets[0].muteFrames(), [], 'bundle must not send any mute frame on open');
    assert.deepEqual(applyCalls[0], {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 16000,
      channelCount: 1,
    }, 'bundle re-applies all three processing constraints once');

    elements = [];
    let text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(
      text.includes('Echo cancellation / noise processing not verified') || text.includes('回声消除/降噪校验未通过'),
      `AEC verification warning is rendered: ${text.slice(0, 1200)}`,
    );
    const diagnostic = elements.find((element) => typeof element.props?.['data-constraints'] === 'string');
    assert.ok(diagnostic, 'raw actual settings are exposed as diagnostics');
    assert.deepEqual(JSON.parse(diagnostic.props['data-constraints']), trackSettings);
    assert.ok(
      text.includes('Echo cancellation: not applied (false)') || text.includes('回声消除: 未生效 (false)'),
      'the ignored echoCancellation constraint is called out with its raw value',
    );
    assert.ok(text.includes('applyConstraints'), 'the warning says the constraint was retried');
    assert.ok(text.includes('still play here') || text.includes('仍会播放 MOSS 回复'), 'mute scope hint is visible');
    assert.ok(!text.includes('mlg-constraints'), 'no raw key leaks');

    // Host syncs THIS connection as muted via its audio WS state frame.
    sockets[0].deliver({ type: 'state', state: 'attached', connectionId: 42, muted: true, mutedConnections: { 42: true, 43: false } });
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(
      text.includes('Muted on this device (no uplink)') || text.includes('仅本机静音（本端不上行）'),
      `state.muted:true shows the local mute tag: ${text.slice(0, 1200)}`,
    );
    assert.ok(
      text.includes('Unmute this device') || text.includes('取消本机静音'),
      'button reflects the connection-scoped mute state',
    );
    assert.equal(sockets[0].muteFrames().length, 0, 'syncing from a Host state frame sends nothing back');

    // The user's explicit unmute goes only over this audio WS.
    const unmute = findByText(elements, 'Unmute this device') ?? findByText(elements, '取消本机静音');
    assert.ok(unmute, 'unmute button exists');
    unmute.props.onClick();
    await flush();
    assert.deepEqual(sockets[0].muteFrames(), [{ type: 'mute', muted: false }]);
    assert.equal(calls.some((call) => call.endpoint === 'call.mute'), false, 'desktop local mute never uses the global RPC');
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(text.includes('Mute this device') || text.includes('仅静音本机'), 'button flips back to local mute');
    assert.ok(
      text.includes('Muted on this device') === false && text.includes('仅本机静音（本端不上行）') === false,
      'the muted tag disappears after the local unmute',
    );

    // ---- Two-layer mute (new Host): explicit switch vs Host global layer ----
    const globalHint = (value) => value.includes('Host global mute is active') || value.includes('Host 已全局静音');
    const localMutedTag = (value) => value.includes('Muted on this device') || value.includes('仅本机静音（本端不上行）');
    const pillGlobalFlag = (nodes) => nodes.some((element) => element.props?.className === 'mlg-pill-flag');
    // Confirm the pending local unmute first (effective unmuted, global off).
    sockets[0].deliver({ type: 'state', state: 'attached', connectionId: 42, muted: false, explicitMuted: false, globalMuted: false });
    // Host global mute active while THIS connection is explicitly muted.
    sockets[0].deliver({ type: 'state', state: 'attached', connectionId: 42, muted: true, explicitMuted: true, globalMuted: true });
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(localMutedTag(text), `explicitMuted:true still shows the local mute tag: ${text.slice(0, 1200)}`);
    assert.ok(globalHint(text), `globalMuted:true shows the Host global mute notice: ${text.slice(0, 1600)}`);
    assert.ok(text.includes('cannot lift') || text.includes('cannot clear') || text.includes('无法解除') || text.includes('不能解除'), 'notice says the local button cannot lift the global layer');
    assert.ok(text.includes('still play here') || text.includes('仍会播放 MOSS 回复'), 'updated mute scope hint stays visible');
    assert.ok(pillGlobalFlag(elements), 'collapsed pill carries a global-mute indicator while live');

    // User clicks the local unmute button: one connection-scoped mute frame; the
    // local tag disappears but the global notice and effective gate remain.
    const unmuteUnderGlobal = findByText(elements, 'Unmute this device') ?? findByText(elements, '取消本机静音');
    assert.ok(unmuteUnderGlobal, 'unmute button exists under the global layer');
    unmuteUnderGlobal.props.onClick();
    await flush();
    assert.deepEqual(sockets[0].muteFrames().at(-1), { type: 'mute', muted: false }, 'local unmute still only sends this socket mute frame');
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(!localMutedTag(text), 'explicitMuted:false clears the local mute tag after the local unmute');
    assert.ok(globalHint(text), 'global notice remains after the local unmute (the button cannot lift the global layer)');
    assert.ok(findByText(elements, 'Mute this device') ?? findByText(elements, '仅静音本机'), 'button reflects explicit unmuted state');
    assert.ok(pillGlobalFlag(elements), 'pill keeps the global-mute indicator');

    // Host confirms explicitMuted:false while effective muted stays true (global).
    sockets[0].deliver({ type: 'state', state: 'attached', connectionId: 42, muted: true, explicitMuted: false, globalMuted: true });
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(!localMutedTag(text), 'Host confirms explicit unmuted: no local muted tag');
    assert.ok(globalHint(text), 'Host still reports the global layer: notice stays visible');
    assert.ok(elements.some((element) => element.props?.title === 'This button only toggles this connection\'s explicit mute and cannot lift the Host global mute; this device\'s microphone is not uploading while the global mute is active.'
      || element.props?.title === '本机按钮只切换本连接的显式静音，无法解除 Host 的全局静音；全局静音期间本机麦克风暂不上行。'), 'mute button title explains the local button cannot lift the global layer');

    // Host lifts the global layer: hint disappears, explicit switch stays unmuted.
    sockets[0].deliver({ type: 'state', state: 'attached', connectionId: 42, muted: false, explicitMuted: false, globalMuted: false });
    elements = [];
    text = runtime.renderRoot(overlay, undefined, elements);
    assert.ok(!globalHint(text), 'global notice clears once Host reports globalMuted:false');
    assert.ok(!localMutedTag(text), 'explicit switch stays unmuted after the global layer clears');
    assert.ok(!pillGlobalFlag(elements), 'pill global-mute indicator clears');
    assert.ok(findByText(elements, 'Mute this device') ?? findByText(elements, '仅静音本机'), 'button is back to local mute');
  } finally {
    runtime.dispose();
    effects[0]?.();
    for (const key of ['WebSocket', 'AudioContext', 'AudioWorkletNode', 'navigator']) {
      const descriptor = saved[key];
      if (descriptor === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, descriptor);
    }
  }
});
