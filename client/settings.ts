/**
 * `settings.section` entry: the owner-facing configuration page.
 *
 * DSH has no schema-driven form API for third-party plugins, so every card is
 * a hand-written React component that talks to the Host control plane. Secret
 * values are only ever written (password inputs, never echoed back); the
 * backend-model-read switch requires an explicit risk confirmation.
 */
import { icon } from './icons';
import type { DictKey, Translate } from './i18n';
import { CredentialReminderCard } from './credential-reminder';
import {
  callStateMeta,
  clampToRange,
  clampPreviewText,
  decodeBase64Audio,
  formatDateTime,
  formatMediaParam,
  isValidCredentialRef,
  joinList,
  MOSS_KEY_REF,
  mediaParamRange,
  mediaParamSeed,
  mediaParamStep,
  normalizePreviewText,
  normalizeProfile,
  parseFiniteNumber,
  parseList,
  parsePort,
  parseSampleRate,
  previewErrorText,
  profileIssues,
  summarizeWhitelist,
  toggleId,
  voiceOptionLabel,
  VOICE_PREVIEW_DEFAULT_TEXT,
  VOICE_PREVIEW_MAX_CHARS,
  type MediaParamKey,
  type ProfileField,
  type ProfileIssue,
} from './pure';
import {
  areAllDirectToolGroupsExpanded,
  buildDirectToolsPatch,
  bulkSelectGroup,
  clearGroupSelection,
  createToolToggleHandler,
  DIRECT_TOOL_CONTROL_TOOL_COUNT,
  DIRECT_TOOL_DESCRIPTION_MAX_CHARS,
  DIRECT_TOOL_GROUP_ROW_LIMIT,
  DIRECT_TOOL_MOSS_LIMIT,
  DIRECT_TOOLS_MAX_CATALOG_ENTRIES,
  DIRECT_TOOLS_MAX_OUTPUT_RANGE,
  DIRECT_TOOLS_TIMEOUT_RANGE,
  directToolBadges,
  directToolCounts,
  directToolGroupTitle,
  directToolUnavailableReason,
  directToolLimitExceeded,
  groupDirectTools,
  isDirectToolsCatalogUnsupportedCode,
  isDirectToolsFirstRun,
  isDirectToolToggleable,
  mergeReviewedTools,
  normalizeDirectToolCatalog,
  parseDirectToolInteger,
  readDirectToolsSettings,
  toggleAllDirectToolGroups,
  toggleDirectToolGroupExpanded,
  truncateDirectToolDescription,
  isDirectToolGroupExpanded,
  visibleDirectToolGroupEntries,
  type DirectToolBadgeKind,
} from './direct-tools';
import { useCollapsedPref } from './prefs';
import { h, React, type ReactElement, type ReactNode } from './react';
import type { MossLlmPreflightResult, VoiceApi, VoicePreviewResult } from './api';
import {
  gatewayAudioUrls,
  parsePairingText,
  tokenKindOf,
  tokenLastUsedAt,
  visibleTokenRecords,
  type PairingQrResult,
} from './pairing';
import { encodeQrSvg } from './qrcode';
import type { VoiceStore } from './store';
import type {
  ApiResult,
  CredentialEntry,
  DirectToolCatalog,
  DirectToolCatalogEntry,
  DirectToolsSettings,
  GatewayCandidates,
  LlmReviewSettings,
  PluginSettings,
  ProfileLimits,
  SessionCreatePermissionMode,
  SessionCreatePreset,
  SessionsView,
  SettingsView,
  SettingsUpdateResult,
  TailscaleCandidate,
  TokenRecord,
  VoiceOption,
  VoiceProfile,
} from './types';
import {
  Banner,
  Button,
  ConfirmButton,
  copyText,
  Empty,
  Field,
  Modal,
  SectionTitle,
  styleTag,
  Switch,
  Tag,
  useStore,
  type Message,
} from './ui';

export interface SettingsDeps {
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
}

interface PageData {
  settings: SettingsView | null;
  credentials: CredentialEntry[];
  tokens: TokenRecord[];
  sessions: SessionsView | null;
}

type ReloadKey = 'all' | 'settings' | 'credentials' | 'tokens' | 'sessions';

/** P3-3: plaintext token state auto-clears after this long even if never copied. */
const SECRET_VISIBLE_MS = 60_000;

interface CardProps {
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
  reload: (key: ReloadKey) => Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Form atoms                                                                  */
/* -------------------------------------------------------------------------- */

interface TextInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'password' | 'number';
  /** Native bounds of a `number` input (always Host-reported, never hard-coded). */
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  ariaLabel?: string;
  className?: string;
  autoComplete?: string;
}

function TextInput(props: TextInputProps): ReactElement {
  return h('input', {
    ...(props.id === undefined ? {} : { id: props.id }),
    className: `mlg-input${props.className === undefined ? '' : ` ${props.className}`}`,
    type: props.type ?? 'text',
    value: props.value,
    ...(props.min === undefined ? {} : { min: props.min }),
    ...(props.max === undefined ? {} : { max: props.max }),
    ...(props.step === undefined ? {} : { step: props.step }),
    placeholder: props.placeholder,
    disabled: props.disabled === true,
    readOnly: props.readOnly === true,
    autoComplete: props.autoComplete ?? 'off',
    spellCheck: false,
    ...(props.ariaLabel === undefined ? {} : { 'aria-label': props.ariaLabel }),
    onChange: (event: { currentTarget: HTMLInputElement }) => props.onChange(event.currentTarget.value),
  });
}

interface TextAreaProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  rows?: number;
  ariaLabel?: string;
}

function TextArea(props: TextAreaProps): ReactElement {
  return h('textarea', {
    ...(props.id === undefined ? {} : { id: props.id }),
    className: 'mlg-textarea',
    value: props.value,
    placeholder: props.placeholder,
    disabled: props.disabled === true,
    readOnly: props.readOnly === true,
    rows: props.rows ?? 4,
    ...(props.ariaLabel === undefined ? {} : { 'aria-label': props.ariaLabel }),
    onChange: (event: { currentTarget: HTMLTextAreaElement }) => props.onChange(event.currentTarget.value),
  });
}

interface SelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  children: ReactNode;
}

function Select(props: SelectProps): ReactElement {
  return h(
    'select',
    {
      ...(props.id === undefined ? {} : { id: props.id }),
      className: 'mlg-select',
      value: props.value,
      disabled: props.disabled === true,
      ...(props.ariaLabel === undefined ? {} : { 'aria-label': props.ariaLabel }),
      onChange: (event: { currentTarget: HTMLSelectElement }) => props.onChange(event.currentTarget.value),
    },
    props.children,
  );
}

function Card({ title, description, children }: { title: string; description?: string; children: ReactNode }): ReactElement {
  return h(
    'section',
    { className: 'mlg-settings-card' },
    h(
      'div',
      { className: 'mlg-settings-head' },
      h(
        'div',
        null,
        h('h3', { className: 'mlg-settings-title' }, title),
        description === undefined ? null : h('p', { className: 'mlg-settings-desc' }, description),
      ),
    ),
    children,
  );
}

function Feedback({ message }: { message: Message | null }): ReactElement | null {
  return message === null ? null : h(Banner, { tone: message.tone }, message.text);
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function Counter({ text, max, t }: { text: string; max: number; t: Translate }): ReactElement {
  const count = charCount(text);
  return h('span', { className: 'mlg-count', 'data-over': String(count > max) }, t('settings.profile.chars', { count, max }));
}

/* -------------------------------------------------------------------------- */
/* Page data                                                                   */
/* -------------------------------------------------------------------------- */

function usePageData(api: VoiceApi): { data: PageData; error: string | null; loading: boolean; reload: (key: ReloadKey) => Promise<void> } {
  const [data, setData] = React.useState<PageData>({ settings: null, credentials: [], tokens: [], sessions: null });
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = React.useCallback(async (key: ReloadKey): Promise<void> => {
    if (key === 'all') setLoading(true);
    const [settings, credentials, tokens, sessions] = await Promise.all([
      key === 'all' || key === 'settings' ? api.getSettings() : null,
      key === 'all' || key === 'credentials' ? api.listCredentials() : null,
      key === 'all' || key === 'tokens' ? api.listTokens() : null,
      key === 'all' || key === 'sessions' ? api.listSessions() : null,
    ]);
    if (!mounted.current) return;
    setLoading(false);
    setData((previous) => ({
      settings: settings === null ? previous.settings : settings.ok ? settings.value : previous.settings,
      credentials: credentials === null ? previous.credentials : credentials.ok ? credentials.value.credentials : previous.credentials,
      tokens: tokens === null ? previous.tokens : tokens.ok ? tokens.value.tokens : previous.tokens,
      sessions: sessions === null ? previous.sessions : sessions.ok ? sessions.value : previous.sessions,
    }));
    const failure = [settings, credentials, tokens, sessions].find((result) => result !== null && !result.ok);
    setError(failure !== undefined && failure !== null && !failure.ok ? failure.message : null);
  }, [api]);

  React.useEffect(() => {
    void reload('all');
  }, [reload]);

  return { data, error, loading, reload };
}

/* -------------------------------------------------------------------------- */
/* Status                                                                      */
/* -------------------------------------------------------------------------- */

function StatusCard({ store, t, credentials }: CardProps & { credentials: CredentialEntry[] }): ReactElement {
  const snapshot = useStore(store);
  const state = snapshot.state;
  const meta = callStateMeta(state?.state ?? 'idle');
  const moss = credentials.find((entry) => entry.ref === MOSS_KEY_REF);
  return h(
    Card,
    { title: t('settings.status.title') },
    h(
      'div',
      { className: 'mlg-status' },
      h(
        'div',
        { className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, t('settings.status.call')),
        h('span', { className: 'mlg-status-value' }, h(Tag, { tone: meta.tone }, t(meta.labelKey as DictKey))),
      ),
      h(
        'div',
        { className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, t('settings.status.key')),
        h(
          'span',
          { className: 'mlg-status-value' },
          h(Tag, { tone: moss?.configured === true ? 'success' : 'danger' }, moss?.configured === true ? t('settings.status.keyOk') : t('settings.status.keyMissing')),
        ),
      ),
      h(
        'div',
        { className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, t('settings.status.target')),
        h('span', { className: 'mlg-status-value mlg-truncate' }, state?.target?.title ?? t('settings.status.targetNone')),
      ),
    ),
    state !== null && !state.toolRegistryAvailable
      ? h(
        Banner,
        { tone: 'warn' },
        t('status.toolRegistry'),
        state.toolRegistryError === null ? null : h('div', { className: 'mlg-small' }, t('status.toolRegistryDetail', { message: state.toolRegistryError })),
      )
      : null,
  );
}

/**
 * A1: pending "please enter credential" reminders raised by the backend model.
 * Each card shows ref + scrubbed reason and opens an inline password form;
 * saving writes the value through `credentials.set` and clears the reminder.
 */
function CredentialRequestsCard({ api, store, t, reload }: CardProps): ReactElement | null {
  const snapshot = useStore(store);
  const entries = snapshot.state?.pendingCredentialRequests ?? [];
  if (entries.length === 0) return null;
  return h(
    Card,
    { title: t('credentialReminder.sectionTitle'), description: t('credentialReminder.settingsDesc') },
    h(
      'div',
      { className: 'mlg-list' },
      ...entries.map((entry) =>
        h(CredentialReminderCard, {
          key: entry.requestId,
          entry,
          api,
          store,
          t,
          onChanged: () => {
            void reload('credentials');
          },
        }),
      ),
    ),
  );
}

/* -------------------------------------------------------------------------- */
/* Session whitelist                                                           */
/* -------------------------------------------------------------------------- */

function shortTitle(sessions: SessionsView, sessionId: string): string {
  const entry = sessions.available.find((candidate) => candidate.sessionId === sessionId);
  return entry === undefined ? sessionId : entry.title;
}

function WhitelistCard({ api, store, t, reload, sessions }: CardProps & { sessions: SessionsView | null }): ReactElement {
  const [saving, setSaving] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);
  const { collapsed, toggle: toggleCollapsed } = useCollapsedPref('sessions');
  const available = sessions?.available ?? [];
  const allowed = sessions?.allowedSessionIds ?? [];
  const summary = summarizeWhitelist(available, allowed);

  const toggle = async (sessionId: string): Promise<void> => {
    setSaving(sessionId);
    setMessage(null);
    const result = await store.run('settings.set', () => api.setSettings({ allowedSessionIds: toggleId(allowed, sessionId) }));
    await reload('sessions');
    setSaving(null);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.whitelist.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  return h(
    Card,
    { title: t('settings.whitelist.title'), description: t('settings.whitelist.desc') },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h(
        'button',
        {
          type: 'button',
          id: 'mlg-whitelist-toggle',
          className: 'mlg-collapse-toggle',
          'aria-expanded': !collapsed,
          'aria-controls': 'mlg-whitelist-list',
          title: t(collapsed ? 'settings.whitelist.expand' : 'settings.whitelist.collapse'),
          onClick: toggleCollapsed,
        },
        h('span', null, t('settings.whitelist.toggle', { count: summary.selected, total: summary.total })),
        h('span', { className: 'mlg-collapse-arrow', 'aria-hidden': 'true' }, collapsed ? '▸' : '▾'),
      ),
      sessions === null || sessions.currentTarget === null
        ? null
        : h('span', { className: 'mlg-small mlg-muted' }, `${t('settings.whitelist.current')}: ${shortTitle(sessions, sessions.currentTarget)}`),
    ),
    allowed.length === 0 ? h(Banner, { tone: 'warn' }, t('settings.whitelist.empty')) : null,
    available.length === 0
      ? h(Empty, {}, t('settings.whitelist.none'))
      : collapsed
        ? null
        : h(
          'div',
          { id: 'mlg-whitelist-list', className: 'mlg-list mlg-scroll' },
          ...available.map((entry) =>
            h(
              'label',
              { key: entry.sessionId, className: 'mlg-check-row' },
              h('input', {
                type: 'checkbox',
                checked: entry.allowed,
                disabled: saving !== null,
                onChange: () => void toggle(entry.sessionId),
              }),
              h(
                'span',
                { className: 'mlg-list-row-main mlg-grow' },
                h('span', { className: 'mlg-truncate' }, entry.title),
                h(
                  'span',
                  { className: 'mlg-small mlg-secondary' },
                  t('settings.whitelist.workspace', { name: entry.workspace || t('common.unknown') }),
                ),
              ),
              h(Tag, { tone: entry.running ? 'info' : undefined }, entry.running ? t('settings.whitelist.running') : t('settings.whitelist.idle')),
            ),
          ),
        ),
    h(Feedback, { message }),
  );
}

/* -------------------------------------------------------------------------- */
/* Voice-created session permission                                            */
/* -------------------------------------------------------------------------- */

function SessionPermissionCard({ api, store, t, reload, settings }: CardProps & { settings: SettingsView | null }): ReactElement {
  const stored: SessionCreatePermissionMode = settings?.settings.sessionCreatePermission ?? 'auto';
  const storedPreset: SessionCreatePreset = settings?.settings.sessionCreatePreset === 'default' ? 'default' : 'standard';
  const [mode, setMode] = React.useState<SessionCreatePermissionMode>(stored);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  const initialized = React.useRef(settings !== null);
  const [preset, setPreset] = React.useState<SessionCreatePreset>(storedPreset);
  const [presetBusy, setPresetBusy] = React.useState(false);
  const [presetMessage, setPresetMessage] = React.useState<Message | null>(null);
  const presetInitialized = React.useRef(settings !== null);

  React.useEffect(() => {
    if (initialized.current || settings === null) return;
    initialized.current = true;
    const next = settings.settings.sessionCreatePermission;
    if (next === 'auto' || next === 'workspace-write' || next === 'default') setMode(next);
  }, [settings]);

  React.useEffect(() => {
    if (presetInitialized.current || settings === null) return;
    presetInitialized.current = true;
    const next = settings.settings.sessionCreatePreset;
    if (next === 'standard' || next === 'default') setPreset(next);
  }, [settings]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    const result = await store.run('settings.set', () => api.setSettings({ sessionCreatePermission: mode }));
    await reload('settings');
    setBusy(false);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.sessionPermission.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  const savePreset = async (): Promise<void> => {
    setPresetBusy(true);
    setPresetMessage(null);
    const result = await store.run('settings.set', () => api.setSettings({ sessionCreatePreset: preset }));
    await reload('settings');
    setPresetBusy(false);
    setPresetMessage(
      result.ok
        ? { tone: 'success', text: t('settings.sessionCreatePreset.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  return h(
    Card,
    { title: t('settings.sessionPermission.title'), description: t('settings.sessionPermission.desc') },
    h(
      Field,
      { label: t('settings.sessionPermission.label'), htmlFor: 'mlg-session-permission' },
      h(
        Select,
        {
          id: 'mlg-session-permission',
          value: mode,
          ariaLabel: t('settings.sessionPermission.label'),
          onChange: (next: string) => {
            if (next === 'auto' || next === 'workspace-write' || next === 'default') setMode(next);
          },
        },
        h('option', { value: 'auto' }, t('settings.sessionPermission.option.auto')),
        h('option', { value: 'workspace-write' }, t('settings.sessionPermission.option.workspaceWrite')),
        h('option', { value: 'default' }, t('settings.sessionPermission.option.default')),
      ),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.sessionPermission.autoHint')),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy, onClick: () => void save() }, t('settings.sessionPermission.save')),
    ),
    h(Feedback, { message }),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.sessionCreatePreset.title')),
    h(
      Field,
      { label: t('settings.sessionCreatePreset.label'), htmlFor: 'mlg-session-create-preset' },
      h(
        Select,
        {
          id: 'mlg-session-create-preset',
          value: preset,
          ariaLabel: t('settings.sessionCreatePreset.label'),
          onChange: (next: string) => {
            if (next === 'standard' || next === 'default') setPreset(next);
          },
        },
        h('option', { value: 'standard' }, t('settings.sessionCreatePreset.option.standard')),
        h('option', { value: 'default' }, t('settings.sessionCreatePreset.option.default')),
      ),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.sessionCreatePreset.desc')),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.sessionCreatePreset.hint')),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy: presetBusy, onClick: () => void savePreset() }, t('settings.sessionCreatePreset.save')),
    ),
    h(Feedback, { message: presetMessage }),
  );
}

/* -------------------------------------------------------------------------- */
/* LLM review                                                                  */
/* -------------------------------------------------------------------------- */

/** Absent / illegal `settings.llmReview` fields read as the Host defaults. */
function readLlmReviewSettings(settings: SettingsView | null): LlmReviewSettings {
  const raw = settings?.settings.llmReview;
  return {
    model: raw?.model === 'dsh-auxiliary' ? 'dsh-auxiliary' : 'moss',
    watchdog: raw?.watchdog === 'shadow' || raw?.watchdog === 'on' ? raw.watchdog : 'off',
    prevoice: raw?.prevoice === 'shadow' || raw?.prevoice === 'on' ? raw.prevoice : 'off',
  };
}

function LlmReviewCard({ api, store, t, reload, settings }: CardProps & { settings: SettingsView | null }): ReactElement {
  const [draft, setDraft] = React.useState<LlmReviewSettings>(() => readLlmReviewSettings(settings));
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  const initialized = React.useRef(settings !== null);

  React.useEffect(() => {
    if (initialized.current || settings === null) return;
    initialized.current = true;
    setDraft(readLlmReviewSettings(settings));
  }, [settings]);

  const setField = (field: keyof LlmReviewSettings, value: string): void => {
    setDraft((previous) => {
      if (field === 'model') {
        return { ...previous, model: value === 'dsh-auxiliary' ? 'dsh-auxiliary' : 'moss' };
      }
      const mode = value === 'shadow' || value === 'on' ? value : 'off';
      return field === 'watchdog' ? { ...previous, watchdog: mode } : { ...previous, prevoice: mode };
    });
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    const result = await store.run('settings.set', () => api.setSettings({ llmReview: draft }));
    await reload('settings');
    setBusy(false);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.llmReview.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  const modeOptions = (): ReactElement[] => [
    h('option', { key: 'off', value: 'off' }, t('settings.llmReview.mode.off')),
    h('option', { key: 'shadow', value: 'shadow' }, t('settings.llmReview.mode.shadow')),
    h('option', { key: 'on', value: 'on' }, t('settings.llmReview.mode.on')),
  ];

  return h(
    Card,
    { title: t('settings.llmReview.title'), description: t('settings.llmReview.desc') },
    h(
      Field,
      { label: t('settings.llmReview.model'), htmlFor: 'mlg-llm-review-model' },
      h(
        Select,
        {
          id: 'mlg-llm-review-model',
          value: draft.model,
          ariaLabel: t('settings.llmReview.model'),
          onChange: (next: string) => setField('model', next),
        },
        h('option', { value: 'moss' }, t('settings.llmReview.option.moss')),
        h('option', { value: 'dsh-auxiliary' }, t('settings.llmReview.option.dshAuxiliary')),
      ),
    ),
    h(
      Field,
      { label: t('settings.llmReview.watchdog'), htmlFor: 'mlg-llm-review-watchdog' },
      h(
        Select,
        {
          id: 'mlg-llm-review-watchdog',
          value: draft.watchdog,
          ariaLabel: t('settings.llmReview.watchdog'),
          onChange: (next: string) => setField('watchdog', next),
        },
        ...modeOptions(),
      ),
    ),
    h(
      Field,
      { label: t('settings.llmReview.prevoice'), htmlFor: 'mlg-llm-review-prevoice' },
      h(
        Select,
        {
          id: 'mlg-llm-review-prevoice',
          value: draft.prevoice,
          ariaLabel: t('settings.llmReview.prevoice'),
          onChange: (next: string) => setField('prevoice', next),
        },
        ...modeOptions(),
      ),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.llmReview.shadowHint')),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy, onClick: () => void save() }, t('settings.llmReview.save')),
    ),
    h(Feedback, { message }),
  );
}

/* -------------------------------------------------------------------------- */
/* MOSS credential                                                             */
/* -------------------------------------------------------------------------- */

/** Client-side cap for one text-model preflight RPC (a hung panel settles after ~45 s). */
const LLM_PREFLIGHT_CLIENT_TIMEOUT_MS = 45_000;

function MossCredentialCard({ api, store, t, reload, credentials }: CardProps & { credentials: CredentialEntry[] }): ReactElement {
  const [value, setValue] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  const [llmBusy, setLlmBusy] = React.useState(false);
  const [llmMessage, setLlmMessage] = React.useState<Message | null>(null);
  const entry = credentials.find((candidate) => candidate.ref === MOSS_KEY_REF);
  const writable = entry?.writable !== false;

  const save = async (): Promise<void> => {
    if (value.length === 0) return;
    setBusy(true);
    setMessage(null);
    const result = await store.run('credentials.set', () => api.setCredential(MOSS_KEY_REF, value));
    await reload('credentials');
    setBusy(false);
    if (result.ok) {
      setValue('');
      setMessage({ tone: 'success', text: t('settings.moss.saved') });
    } else {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
    }
  };

  const remove = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    const result = await store.run('credentials.delete', () => api.deleteCredential(MOSS_KEY_REF));
    await reload('credentials');
    setBusy(false);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.moss.deleted') }
        : { tone: 'danger', text: t('common.error', { message: result.message }) },
    );
  };

  const testLlm = async (): Promise<void> => {
    setLlmBusy(true);
    setLlmMessage(null);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller === null
      ? null
      : setTimeout(() => {
        try {
          controller.abort();
        } catch {
          /* already aborted */
        }
      }, LLM_PREFLIGHT_CLIENT_TIMEOUT_MS);
    let result: ApiResult<MossLlmPreflightResult>;
    try {
      result = await store.run('mossLlm.preflight', () => api.mossLlmPreflight(controller?.signal));
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    setLlmBusy(false);
    if (!result.ok) {
      setLlmMessage({ tone: 'danger', text: t('settings.moss.testFailed', { code: result.code }) });
      return;
    }
    const preflight = result.value;
    if (preflight.ok) {
      setLlmMessage({
        tone: 'success',
        text: t('settings.moss.testOk', {
          model: preflight.model,
          latency: Math.round(preflight.latencyMs?.chat ?? 0),
        }),
      });
    } else {
      setLlmMessage({
        tone: 'danger',
        text: t('settings.moss.testFailed', { code: preflight.errorCode ?? 'unknown' }),
      });
    }
  };

  return h(
    Card,
    { title: t('settings.moss.title'), description: t('settings.moss.desc') },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h('span', { className: 'mlg-mono' }, MOSS_KEY_REF),
      h(
        'span',
        { className: 'mlg-row mlg-wrap' },
        h(Tag, { tone: entry?.configured === true ? 'success' : 'danger' }, entry?.configured === true ? t('settings.moss.configured') : t('settings.moss.missing')),
        entry?.masked === undefined ? null : h('span', { className: 'mlg-small mlg-muted' }, t('settings.moss.masked', { masked: entry.masked })),
        entry?.source === undefined ? null : h('span', { className: 'mlg-small mlg-muted' }, t('settings.moss.source', { source: entry.source })),
      ),
    ),
    writable
      ? h(
        Field,
        { label: t('settings.moss.value'), htmlFor: 'mlg-moss-key' },
        h(TextInput, {
          id: 'mlg-moss-key',
          type: 'password',
          value,
          onChange: setValue,
          placeholder: t('settings.moss.placeholder'),
          autoComplete: 'new-password',
        }),
      )
      : h(Banner, { tone: 'warn' }, t('settings.moss.readOnly', { source: entry?.source ?? t('common.unknown') })),
    h(
      'div',
      { className: 'mlg-row mlg-wrap' },
      h(Button, { variant: 'primary', busy, disabled: !writable || value.length === 0, onClick: () => void save() }, t('settings.moss.save')),
      h(
        ConfirmButton,
        { disabled: !writable || entry?.configured !== true || busy, confirmLabel: t('settings.moss.deleteConfirm'), onConfirm: () => void remove() },
        t('settings.moss.delete'),
      ),
    ),
    h(
      'div',
      { className: 'mlg-row mlg-wrap' },
      h(Button, { busy: llmBusy, disabled: entry?.configured !== true || busy, onClick: () => void testLlm() }, t('settings.moss.testLlm')),
    ),
    h(Feedback, { message: llmMessage }),
    h(Feedback, { message }),
  );
}

/* -------------------------------------------------------------------------- */
/* User credentials                                                            */
/* -------------------------------------------------------------------------- */

function UserCredentialsCard({ api, store, t, reload, credentials }: CardProps & { credentials: CredentialEntry[] }): ReactElement {
  const [ref, setRef] = React.useState('');
  const [value, setValue] = React.useState('');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);
  const [confirmRead, setConfirmRead] = React.useState<CredentialEntry | null>(null);
  const entries = credentials.filter((entry) => entry.kind === 'user');

  const save = async (): Promise<void> => {
    if (!isValidCredentialRef(ref)) {
      setMessage({ tone: 'danger', text: t('settings.creds.refInvalid') });
      return;
    }
    if (ref === MOSS_KEY_REF) {
      setMessage({ tone: 'danger', text: t('settings.creds.refReserved') });
      return;
    }
    if (value.length === 0) {
      setMessage({ tone: 'danger', text: t('settings.creds.valueRequired') });
      return;
    }
    setBusy('save');
    setMessage(null);
    const result = await store.run('credentials.set', () => api.setCredential(ref, value));
    await reload('credentials');
    setBusy(null);
    if (result.ok) {
      setRef('');
      setValue('');
      setMessage({ tone: 'success', text: t('settings.creds.saved', { ref }) });
    } else {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
    }
  };

  const remove = async (target: string): Promise<void> => {
    setBusy(`delete:${target}`);
    setMessage(null);
    const result = await store.run('credentials.delete', () => api.deleteCredential(target));
    await reload('credentials');
    setBusy(null);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.creds.deleted', { ref: target }) }
        : { tone: 'danger', text: t('common.error', { message: result.message }) },
    );
  };

  const setBackendRead = async (target: string, allow: boolean): Promise<void> => {
    setBusy(`read:${target}`);
    setMessage(null);
    const result = await store.run('credentials.toggleBackendRead', () => api.toggleBackendRead(target, allow));
    await reload('credentials');
    setBusy(null);
    setMessage(
      result.ok
        ? { tone: 'success', text: allow ? t('settings.creds.backendReadOn') : t('settings.creds.backendReadOff') }
        : { tone: 'danger', text: t('common.error', { message: result.message }) },
    );
  };

  return h(
    Card,
    { title: t('settings.creds.title'), description: t('settings.creds.desc') },
    entries.length === 0
      ? h(Empty, {}, t('settings.creds.empty'))
      : h(
        'div',
        { className: 'mlg-list' },
        ...entries.map((entry) =>
          h(
            'div',
            { key: entry.ref, className: 'mlg-list-row' },
            h(
              'div',
              { className: 'mlg-list-row-main' },
              h(
                'span',
                { className: 'mlg-row mlg-wrap' },
                h('span', { className: 'mlg-mono' }, entry.ref),
                h(Tag, { tone: entry.configured ? 'success' : 'danger' }, entry.configured ? t('settings.creds.configured') : t('settings.creds.missing')),
                entry.masked === undefined ? null : h('span', { className: 'mlg-small mlg-muted' }, t('settings.creds.masked', { masked: entry.masked })),
              ),
              h('span', { className: 'mlg-small mlg-secondary' }, t('settings.creds.backendReadHint')),
            ),
            h(
              'div',
              { className: 'mlg-list-row-actions' },
              h(Switch, {
                checked: entry.allowBackendModelRead,
                label: `${t('settings.creds.backendRead')}: ${entry.ref}`,
                disabled: busy !== null,
                onChange: (next: boolean) => {
                  if (next) setConfirmRead(entry);
                  else void setBackendRead(entry.ref, false);
                },
              }),
              h(
                ConfirmButton,
                { disabled: busy !== null, confirmLabel: t('settings.creds.deleteConfirm'), onConfirm: () => void remove(entry.ref) },
                t('settings.creds.delete'),
              ),
            ),
          ),
        ),
      ),
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        { label: t('settings.creds.ref'), htmlFor: 'mlg-cred-ref' },
        h(TextInput, { id: 'mlg-cred-ref', value: ref, onChange: setRef, placeholder: t('settings.creds.refPlaceholder') }),
      ),
      h(
        Field,
        { label: t('settings.creds.value'), htmlFor: 'mlg-cred-value' },
        h(TextInput, {
          id: 'mlg-cred-value',
          type: 'password',
          value,
          onChange: setValue,
          placeholder: t('settings.creds.valuePlaceholder'),
          autoComplete: 'new-password',
        }),
      ),
    ),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy: busy === 'save', disabled: busy !== null, icon: icon('plus', 14), onClick: () => void save() }, t('settings.creds.save')),
    ),
    h(Feedback, { message }),
    h(
      Modal,
      {
        open: confirmRead !== null,
        title: t('settings.creds.warnTitle'),
        onClose: () => setConfirmRead(null),
        actions: [
          h(Button, { key: 'cancel', onClick: () => setConfirmRead(null) }, t('settings.creds.warnCancel')),
          h(
            Button,
            {
              key: 'confirm',
              variant: 'danger',
              onClick: () => {
                const target = confirmRead;
                setConfirmRead(null);
                if (target !== null) void setBackendRead(target.ref, true);
              },
            },
            t('settings.creds.warnConfirm'),
          ),
        ],
      },
      t('settings.creds.warnBody'),
    ),
  );
}

/* -------------------------------------------------------------------------- */
/* Tokens                                                                      */
/* -------------------------------------------------------------------------- */

function TokensCard({ api, store, t, reload, tokens }: CardProps & { tokens: TokenRecord[] }): ReactElement {
  const [label, setLabel] = React.useState('');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);
  const [created, setCreated] = React.useState<{ token: string; id: string } | null>(null);
  const [copied, setCopied] = React.useState(false);
  // One-time pairing QR: payload result + precomputed SVG geometry. Cleared on
  // timeout, dismiss, or as soon as the freshly minted token is revoked.
  const [pairing, setPairing] = React.useState<{ result: PairingQrResult; geometry: ReturnType<typeof encodeQrSvg> } | null>(null);
  const [pairingCopied, setPairingCopied] = React.useState<'payload' | null>(null);
  // H-2: clock used for the remaining-lifetime hint and to hide expired tokens.
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  // Whether a plaintext-holding token was already observed in the active list:
  // if it disappears from a later reload it was revoked -> drop the plaintext.
  const createdListed = React.useRef(false);
  const pairingListed = React.useRef(false);
  // Ids for which this component already asked the Host to revoke a pairing
  // token (close / 60 s timeout / unmount) — revocations are best effort and
  // idempotent, the server-side TTL remains the backstop.
  // Lazily initialized: some minimal hook runtimes return the ref slot without
  // its `.current` until it is assigned once.
  const revokedPairingIds = React.useRef<Set<string> | null>(null);
  if (revokedPairingIds.current === null || revokedPairingIds.current === undefined) revokedPairingIds.current = new Set();
  const tokensRef = React.useRef<TokenRecord[]>(tokens);
  tokensRef.current = tokens;
  const revokePairingRef = React.useRef<(id: string) => void>(() => undefined);
  revokePairingRef.current = (id: string) => {
    const revoked = revokedPairingIds.current ?? (revokedPairingIds.current = new Set());
    if (id.length === 0 || revoked.has(id)) return;
    const listed = tokensRef.current.find((token) => token.id === id);
    // Already gone / revoked / consumed on the Host: nothing to revoke. A redeemed pairing
    // token is marked consumedAt/revokedAt and the replacement device token is a NEW record
    // with a NEW id, so this cleanup can never revoke the freshly redeemed device token.
    if (listed === undefined || listed.revokedAt !== undefined || listed.consumedAt !== undefined) {
      revoked.add(id);
      return;
    }
    revoked.add(id);
    void (async () => {
      try {
        await api.revokeToken(id);
      } catch {
        /* best effort; the token expires server-side at its TTL anyway */
      }
      try {
        await reload('tokens');
      } catch {
        /* ignore */
      }
    })();
  };

  // The Host hides revoked/expired/consumed pairing tokens by default; filter again here so
  // an audit list (`includeRevoked`) or an older Host can never surface them. Device tokens
  // (kind 'device', or legacy records without kind) stay listed until revoked.
  const activeTokens = visibleTokenRecords(tokens, nowMs);

  // Tick only while something can visibly expire (an open pairing modal or a
  // listed token with `expiresAt`), so an expired short-lived token disappears
  // from the ui even before the next reload.
  React.useEffect(() => {
    const hasExpiring = pairing !== null || tokens.some((token) => typeof token.expiresAt === 'number');
    if (!hasExpiring) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), pairing !== null ? 1000 : 5000);
    return () => clearInterval(interval);
  }, [pairing, tokens]);

  // P3-3: auto-clear the plaintext after a timeout even when untouched.
  React.useEffect(() => {
    if (created === null) return;
    const timer = setTimeout(() => {
      setCreated(null);
      setCopied(false);
    }, SECRET_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [created]);

  // H-2: the QR plaintext is shown for at most 60 s. When that timer fires, the
  // modal is closed (via the close button) or the card unmounts, proactively
  // revoke the freshly minted pairing token on the Host instead of leaving a
  // fully privileged bearer token alive. The server-side token TTL is the
  // backstop if this request is lost.
  React.useEffect(() => {
    if (pairing === null) return;
    const id = pairing.result.record.id;
    const rawExpiresAt = typeof pairing.result.expiresAt === 'number'
      ? pairing.result.expiresAt
      : pairing.result.record.expiresAt;
    const remaining = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt)
      ? Math.max(0, rawExpiresAt - Date.now())
      : SECRET_VISIBLE_MS;
    const timer = setTimeout(() => {
      setPairing(null);
      setPairingCopied(null);
      revokePairingRef.current(id);
    }, Math.min(SECRET_VISIBLE_MS, remaining));
    return () => {
      clearTimeout(timer);
      revokePairingRef.current(id);
    };
  }, [pairing]);

  // P3-3: revoking the token elsewhere (or the reload after a local revoke)
  // clears its plaintext from component state immediately. Active-only lists
  // make a revoked record disappear instead of carrying `revokedAt`, so a
  // previously listed token that is gone now also counts as revoked.
  React.useEffect(() => {
    if (created === null || created.id.length === 0) {
      createdListed.current = false;
      return;
    }
    const listed = activeTokens.find((token) => token.id === created.id);
    if (listed !== undefined) {
      createdListed.current = true;
      return;
    }
    if (createdListed.current) {
      createdListed.current = false;
      setCreated(null);
      setCopied(false);
    }
  }, [tokens, created]);

  React.useEffect(() => {
    if (pairing === null) {
      pairingListed.current = false;
      return;
    }
    const id = pairing.result.record.id;
    const listed = activeTokens.find((token) => token.id === id);
    if (listed !== undefined) {
      pairingListed.current = true;
      return;
    }
    if (pairingListed.current) {
      pairingListed.current = false;
      setPairing(null);
      setPairingCopied(null);
      setMessage({ tone: 'info', text: t('settings.tokens.pairingRevokedCleared') });
    }
  }, [tokens, pairing, t]);

  const create = async (): Promise<void> => {
    setBusy('create');
    setMessage(null);
    const result = await store.run('tokens.create', () => api.createToken(label.trim().length === 0 ? undefined : label.trim()));
    await reload('tokens');
    setBusy(null);
    if (result.ok) {
      const id = typeof result.value.record?.id === 'string' ? result.value.record.id : '';
      setCreated({ token: result.value.token, id });
      setCopied(false);
      setLabel('');
      setMessage({ tone: 'success', text: t('settings.tokens.created') });
    } else {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
    }
  };

  const revoke = async (id: string): Promise<void> => {
    setBusy(`revoke:${id}`);
    setMessage(null);
    const result = await store.run('tokens.revoke', () => api.revokeToken(id));
    await reload('tokens');
    setBusy(null);
    if (result.ok && created !== null && (created.id === id || created.id.length === 0)) {
      setCreated(null);
      setCopied(false);
    }
    if (result.ok && pairing !== null && pairing.result.record.id === id) {
      setPairing(null);
      setPairingCopied(null);
      setMessage({ tone: 'info', text: t('settings.tokens.pairingRevokedCleared') });
    }
    if (!result.ok) setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
  };

  // Mint a fresh token for QR pairing. The plaintext only exists in this
  // response; it is validated, encoded locally (no external QR service/CDN)
  // and shown once in the modal below with a clipboard fallback.
  const createPairing = async (): Promise<void> => {
    setBusy('pairing');
    setMessage(null);
    const trimmed = label.trim();
    const result = await store.run('pairing.qrcode', () => api.pairingQrcode(trimmed.length === 0 ? undefined : { label: trimmed }));
    setBusy(null);
    if (!result.ok) {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
      return;
    }
    const parsed = parsePairingText(result.value.payloadText);
    if (!parsed.ok) {
      // Never render a QR code for a payload that fails our own validation.
      setMessage({ tone: 'danger', text: t('common.error', { message: parsed.message }) });
      return;
    }
    let geometry: ReturnType<typeof encodeQrSvg>;
    try {
      geometry = encodeQrSvg(result.value.payloadText, { border: 4 });
    } catch (error) {
      setMessage({
        tone: 'danger',
        text: t('settings.tokens.pairingQrFailed', { message: error instanceof Error ? error.message : String(error) }),
      });
      return;
    }
    pairingListed.current = false;
    setPairing({ result: result.value, geometry });
    setPairingCopied(null);
    setLabel('');
    setMessage({ tone: 'success', text: t('settings.tokens.pairingCreated') });
    await reload('tokens');
  };

  const closePairing = (): void => {
    setPairing(null);
    setPairingCopied(null);
  };

  const copyPayload = async (): Promise<void> => {
    if (pairing === null) return;
    const ok = await copyText(pairing.result.payloadText);
    if (ok) {
      setPairingCopied('payload');
      setMessage({ tone: 'success', text: t('settings.tokens.pairingPayloadCopied') });
    }
  };

  const copy = async (): Promise<void> => {
    if (created === null) return;
    const ok = await copyText(created.token);
    if (ok) {
      // P3-3: after a successful copy the plaintext is removed from state so
      // it no longer lingers in the render tree.
      setCopied(true);
      setCreated(null);
      setMessage({ tone: 'success', text: t('settings.tokens.copied') });
    } else {
      setCopied(false);
    }
  };

  return h(
    Card,
    { title: t('settings.tokens.title'), description: t('settings.tokens.desc') },
    activeTokens.length === 0
      ? h(Empty, {}, t('settings.tokens.empty'))
      : h(
        'div',
        { className: 'mlg-list' },
        ...activeTokens.map((token) => {
          const kind = tokenKindOf(token);
          const lastUsedAt = tokenLastUsedAt(token);
          return h(
            'div',
            { key: token.id, className: 'mlg-list-row', 'data-token-id': token.id, 'data-token-kind': kind },
            h(
              'div',
              { className: 'mlg-list-row-main' },
              h(
                'span',
                { className: 'mlg-row mlg-wrap' },
                h('span', null, token.label),
                h(
                  Tag,
                  { tone: kind === 'device' ? 'success' : 'warn' },
                  t(kind === 'device' ? 'settings.tokens.kind.device' : 'settings.tokens.kind.pairing'),
                ),
                h(Tag, { tone: 'success' }, t('settings.tokens.active')),
              ),
              h(
                'span',
                { className: 'mlg-small mlg-secondary' },
                t(kind === 'device' ? 'settings.tokens.kind.deviceHint' : 'settings.tokens.kind.pairingHint'),
              ),
              h(
                'span',
                { className: 'mlg-small mlg-secondary' },
                t('settings.tokens.createdAt', { time: formatDateTime(token.createdAt) }),
              ),
              kind === 'pairing' && typeof token.expiresAt === 'number' && Number.isFinite(token.expiresAt)
                ? h(
                  'span',
                  { className: 'mlg-small mlg-secondary' },
                  t('settings.tokens.expiresAt', { time: formatDateTime(token.expiresAt) }),
                )
                : null,
              lastUsedAt !== null
                ? h(
                  'span',
                  { className: 'mlg-small mlg-secondary' },
                  t('settings.tokens.lastUsedAt', { time: formatDateTime(lastUsedAt) }),
                )
                : null,
            ),
            h(
              'div',
              { className: 'mlg-list-row-actions' },
              h(
                ConfirmButton,
                { disabled: busy !== null, confirmLabel: t('settings.tokens.revokeConfirm'), onConfirm: () => void revoke(token.id) },
                t('settings.tokens.revoke'),
              ),
            ),
          );
        }),
      ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.tokens.hiddenRevokedHint')),
    created === null
      ? null
      : h(
        Field,
        { label: t('settings.tokens.copy') },
        h(
          'div',
          { className: 'mlg-row' },
          h(TextInput, { value: created.token, onChange: () => {}, readOnly: true, className: 'mlg-token', ariaLabel: t('settings.tokens.copy') }),
          h(Button, { size: 'sm', icon: icon(copied ? 'check' : 'copy', 14), onClick: () => void copy() }, copied ? t('common.copied') : t('common.copy')),
          h(
            Button,
            {
              size: 'sm',
              variant: 'ghost',
              onClick: () => {
                setCreated(null);
                setMessage(null);
              },
            },
            t('common.dismiss'),
          ),
        ),
      ),
    h(
      'div',
      { className: 'mlg-row mlg-wrap' },
      h(
        'div',
        { className: 'mlg-grow' },
        h(TextInput, { value: label, onChange: setLabel, placeholder: t('settings.tokens.labelPlaceholder'), ariaLabel: t('settings.tokens.label') }),
      ),
      h(Button, { variant: 'primary', busy: busy === 'create', disabled: busy !== null, icon: icon('key', 14), onClick: () => void create() }, t('settings.tokens.create')),
      h(
        Button,
        { busy: busy === 'pairing', disabled: busy !== null, onClick: () => void createPairing() },
        t('settings.tokens.pairingCreate'),
      ),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.tokens.pairingCreateHint')),
    h(Feedback, { message }),
    pairing === null
      ? null
      : h(
        Modal,
        {
          open: true,
          title: t('settings.tokens.pairingTitle'),
          onClose: closePairing,
          actions: [
            h(
              Button,
              { key: 'payload', size: 'sm', icon: icon(pairingCopied === 'payload' ? 'check' : 'copy', 14), onClick: () => void copyPayload() },
              pairingCopied === 'payload' ? t('common.copied') : t('settings.tokens.pairingCopyPayload'),
            ),
            h(Button, { key: 'close', size: 'sm', variant: 'primary', onClick: closePairing }, t('common.close')),
          ],
        },
        h(
          'div',
          { className: 'mlg-qr-wrap' },
          h(
            'div',
            { className: 'mlg-qr', role: 'img', 'aria-label': t('settings.tokens.pairingTitle') },
            h(
              'svg',
              {
                viewBox: pairing.geometry.viewBox,
                width: 240,
                height: 240,
                xmlns: 'http://www.w3.org/2000/svg',
                shapeRendering: 'crispEdges',
                'aria-hidden': 'true',
                focusable: 'false',
              },
              h('rect', { x: 0, y: 0, width: pairing.geometry.dimension, height: pairing.geometry.dimension, fill: '#ffffff' }),
              h('path', { d: pairing.geometry.path, fill: '#000000' }),
            ),
          ),
          h('div', { className: 'mlg-small mlg-secondary' }, t('settings.tokens.pairingModalHint')),
        ),
        h(
          Banner,
          { tone: pairing.result.reachable ? 'success' : 'warn' },
          pairing.result.reachable
            ? t('settings.tokens.pairingReachable')
            : t(pairing.result.warning === 'loopback-only'
              ? 'settings.tokens.pairingWarningLoopbackOnly'
              : 'settings.tokens.pairingWarningNotRunning'),
        ),
        h('div', { className: 'mlg-small' }, t('settings.tokens.pairingHost', { host: pairing.result.host })),
        h('div', { className: 'mlg-small' }, t('settings.tokens.pairingLabel', { label: pairing.result.label })),
        (() => {
          const rawExpiresAt = typeof pairing.result.expiresAt === 'number'
            ? pairing.result.expiresAt
            : pairing.result.record.expiresAt;
          if (typeof rawExpiresAt !== 'number' || !Number.isFinite(rawExpiresAt)) return null;
          const remainingMs = rawExpiresAt - nowMs;
          return h(
            'div',
            { className: 'mlg-small' },
            remainingMs > 0
              ? t('settings.tokens.pairingExpiresIn', { seconds: String(Math.ceil(remainingMs / 1000)) })
              : t('settings.tokens.pairingExpired'),
          );
        })(),
        h(
          Field,
          { label: t('settings.tokens.pairingPayloadLabel') },
          h(TextArea, {
            value: pairing.result.payloadText,
            onChange: () => {},
            rows: 3,
            readOnly: true,
            ariaLabel: t('settings.tokens.pairingPayloadLabel'),
          }),
        ),
        h('div', { className: 'mlg-small mlg-secondary' }, t('settings.tokens.pairingTokenNote')),
      ),
  );
}

/* -------------------------------------------------------------------------- */
/* Gateway                                                                     */
/* -------------------------------------------------------------------------- */

function GatewayCard({ api, store, t, settings, tokens }: CardProps & { settings: SettingsView | null; tokens?: TokenRecord[] }): ReactElement {
  const gateway = settings?.settings.gateway;
  const [port, setPort] = React.useState(() => String(gateway?.port ?? 17862));
  const [tailscaleEnabled, setTailscaleEnabled] = React.useState(gateway?.tailscaleEnabled === true);
  const [tailscaleAddress, setTailscaleAddress] = React.useState(gateway?.tailscaleAddress ?? '');
  const [allowlist, setAllowlist] = React.useState(() => joinList(gateway?.sourceAllowlist ?? []));
  const [candidates, setCandidates] = React.useState<TailscaleCandidate[]>([]);
  const [candidatesError, setCandidatesError] = React.useState<string | null>(null);
  const [manualAddress, setManualAddress] = React.useState(false);
  const [probing, setProbing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  const [autoToken, setAutoToken] = React.useState<{ token: string; id: string } | null>(null);
  const [gatewayInfo, setGatewayInfo] = React.useState<GatewayCandidates | null>(null);
  const [copied, setCopied] = React.useState(false);
  const initialized = React.useRef(settings !== null);
  const mounted = React.useRef(true);
  // Whether the auto token was already observed in the active-only token list.
  const autoTokenListed = React.useRef(false);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // P3-3: the auto-generated plaintext is cleared on timeout, after a
  // successful copy, or when that token record is revoked.
  React.useEffect(() => {
    if (autoToken === null) return;
    const timer = setTimeout(() => {
      setAutoToken(null);
      setCopied(false);
    }, SECRET_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [autoToken]);

  React.useEffect(() => {
    if (autoToken === null || autoToken.id.length === 0) {
      autoTokenListed.current = false;
      return;
    }
    const listed = (tokens ?? []).find((token) => token.id === autoToken.id);
    if (listed !== undefined && listed.revokedAt !== undefined) {
      autoTokenListed.current = false;
      setAutoToken(null);
      setCopied(false);
      return;
    }
    if (listed !== undefined) {
      autoTokenListed.current = true;
      return;
    }
    // The Host hides revoked tokens, so a previously listed token that is gone
    // from a newer reload was revoked: clear the plaintext immediately.
    if (autoTokenListed.current) {
      autoTokenListed.current = false;
      setAutoToken(null);
      setCopied(false);
    }
  }, [tokens, autoToken]);

  React.useEffect(() => {
    if (initialized.current || gateway === undefined) return;
    initialized.current = true;
    setPort(String(gateway.port));
    setTailscaleEnabled(gateway.tailscaleEnabled);
    setTailscaleAddress(gateway.tailscaleAddress);
    setAllowlist(joinList(gateway.sourceAllowlist));
  }, [gateway]);

  // A6: ask the Host for the Tailscale addresses it detected on this machine
  // (100.64.0.0/10 and fd7a:115c:a1e0::/48 only). If the Host auto-created a
  // first-run token, its plaintext is only ever returned here once.
  const probe = React.useCallback(async (): Promise<void> => {
    setProbing(true);
    let result: Awaited<ReturnType<VoiceApi['gatewayCandidates']>>;
    try {
      result = await api.gatewayCandidates();
    } catch (error) {
      setProbing(false);
      if (mounted.current) setCandidatesError(error instanceof Error ? error.message : String(error));
      return;
    }
    setProbing(false);
    if (!mounted.current) return;
    if (!result.ok) {
      setCandidatesError(result.message);
      return;
    }
    setCandidatesError(null);
    setCandidates(Array.isArray(result.value.candidates) ? result.value.candidates : []);
    setGatewayInfo(result.value);
    const pending = result.value.autoToken;
    if (pending !== null && pending !== undefined && typeof pending.token === 'string' && pending.token.length > 0) {
      autoTokenListed.current = false;
      setAutoToken({ token: pending.token, id: typeof pending.record?.id === 'string' ? pending.record.id : '' });
      setCopied(false);
      setMessage({ tone: 'success', text: t('settings.gateway.autoTokenCreated') });
    }
  }, [api, t]);

  React.useEffect(() => {
    void probe();
  }, [probe]);

  const save = async (): Promise<void> => {
    const parsedPort = parsePort(port);
    if (parsedPort === null) {
      setMessage({ tone: 'danger', text: t('settings.gateway.portInvalid') });
      return;
    }
    setBusy(true);
    setMessage(null);
    const sourceAllowlist = parseList(allowlist, 256, 128).values;
    const result = await store.run('settings.set', () =>
      api.setSettings({
        gateway: {
          port: parsedPort,
          tailscaleEnabled,
          tailscaleAddress: tailscaleAddress.trim(),
          sourceAllowlist,
        },
      }),
    );
    setBusy(false);
    if (result.ok) {
      const created = result.value.autoToken ?? null;
      if (created !== null && typeof created.token === 'string' && created.token.length > 0) {
        autoTokenListed.current = false;
        setAutoToken({ token: created.token, id: typeof created.record?.id === 'string' ? created.record.id : '' });
        setCopied(false);
        setMessage({ tone: 'success', text: t('settings.gateway.savedAutoToken') });
      } else {
        setMessage({ tone: 'success', text: t('settings.gateway.saved') });
      }
    } else {
      setMessage({ tone: 'danger', text: t('settings.saveFailed', { message: result.message }) });
    }
  };

  const copyAuto = async (): Promise<void> => {
    if (autoToken === null) return;
    const ok = await copyText(autoToken.token);
    if (ok) {
      setCopied(true);
      setAutoToken(null);
      setMessage({ tone: 'success', text: t('settings.gateway.autoTokenCopied') });
    } else {
      setCopied(false);
    }
  };

  const candidateMatches = candidates.some((candidate) => candidate.address === tailscaleAddress);
  const showSelect = candidates.length > 0 && !manualAddress;
  const hasCustomSaved = tailscaleAddress.trim().length > 0 && !candidateMatches;
  const addressLines = gatewayAudioUrls(gatewayInfo);

  return h(
    Card,
    { title: t('settings.gateway.title'), description: t('settings.gateway.desc') },
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        { label: t('settings.gateway.port'), htmlFor: 'mlg-gateway-port' },
        h(TextInput, { id: 'mlg-gateway-port', type: 'number', value: port, onChange: setPort }),
      ),
      h(
        'div',
        { className: 'mlg-field' },
        h('span', { className: 'mlg-field-label' }, t('settings.gateway.tailscale')),
        h(
          'div',
          { className: 'mlg-row' },
          h(Switch, { checked: tailscaleEnabled, onChange: setTailscaleEnabled, label: t('settings.gateway.tailscale') }),
          h('span', { className: 'mlg-small mlg-secondary' }, t('settings.gateway.tailscaleHint')),
        ),
      ),
    ),
    h(
      Field,
      {
        label: t('settings.gateway.tailscaleAddress'),
        htmlFor: showSelect ? 'mlg-gateway-address-select' : 'mlg-gateway-address',
        hint: candidates.length === 0
          ? (candidatesError === null ? t('settings.gateway.tailscaleNone') : t('settings.gateway.tailscaleProbeFailed', { message: candidatesError }))
          : t('settings.gateway.tailscaleDetected', { count: candidates.length }),
        counter: h(
          Button,
          { size: 'sm', variant: 'ghost', busy: probing, disabled: probing, onClick: () => void probe() },
          t('settings.gateway.tailscaleRefresh'),
        ),
      },
      showSelect
        ? h(
          Select,
          {
            id: 'mlg-gateway-address-select',
            value: tailscaleAddress,
            disabled: !tailscaleEnabled,
            onChange: (value: string) => {
              if (value === '__manual__') setManualAddress(true);
              else setTailscaleAddress(value);
            },
          },
          h('option', { value: '' }, t('settings.gateway.tailscaleChoose')),
          ...candidates.map((candidate) =>
            h('option', { key: candidate.address, value: candidate.address }, `${candidate.address} · ${candidate.family} · ${candidate.interface}`),
          ),
          hasCustomSaved ? h('option', { value: tailscaleAddress }, t('settings.gateway.tailscaleCurrent', { address: tailscaleAddress })) : null,
          h('option', { value: '__manual__' }, t('settings.gateway.tailscaleManual')),
        )
        : h(
          'div',
          { className: 'mlg-field' },
          h(TextInput, {
            id: 'mlg-gateway-address',
            value: tailscaleAddress,
            onChange: setTailscaleAddress,
            placeholder: t('settings.gateway.tailscaleAddressPlaceholder'),
            disabled: !tailscaleEnabled,
          }),
          candidates.length > 0
            ? h(
              'div',
              { className: 'mlg-row' },
              h(
                'button',
                { type: 'button', className: 'mlg-link', onClick: () => setManualAddress(false) },
                t('settings.gateway.tailscaleBackToCandidates', { count: candidates.length }),
              ),
            )
            : null,
        ),
    ),
    h(
      Field,
      { label: t('settings.gateway.allowlist'), htmlFor: 'mlg-gateway-allowlist', hint: t('settings.gateway.allowlistHint') },
      h(TextArea, { id: 'mlg-gateway-allowlist', value: allowlist, onChange: setAllowlist, rows: 3 }),
    ),
    h(
      Field,
      { label: t('settings.gateway.addressesLabel'), hint: t('settings.gateway.addressesHint') },
      addressLines.length === 0
        ? h('div', { className: 'mlg-small mlg-secondary' }, t('settings.gateway.addressesNone'))
        : h(
          'div',
          { className: 'mlg-address-list' },
          h(
            'div',
            { className: 'mlg-small mlg-secondary' },
            t('settings.gateway.addressesRunning', { count: addressLines.length, port: gatewayInfo?.port ?? addressLines[0]?.port ?? '' }),
          ),
          ...addressLines.map((line) =>
            h(
              'div',
              { key: line.url, className: 'mlg-address-row' },
              h('code', { className: 'mlg-address-url' }, line.url),
              h(
                Tag,
                { tone: line.kind === 'tailscale' ? 'success' : undefined },
                line.kind === 'tailscale'
                  ? t('settings.gateway.addressTailscaleTag')
                  : (line.kind === 'loopback' ? t('settings.gateway.addressLoopbackTag') : line.family),
              ),
            ),
          ),
        ),
    ),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy, onClick: () => void save() }, t('settings.gateway.save')),
    ),
    h(Feedback, { message }),
    autoToken === null
      ? null
      : h(
        Field,
        { label: t('settings.gateway.autoTokenLabel'), hint: t('settings.gateway.autoTokenHint') },
        h(
          'div',
          { className: 'mlg-row' },
          h(TextInput, { value: autoToken.token, onChange: () => {}, readOnly: true, className: 'mlg-token', ariaLabel: t('settings.gateway.autoTokenLabel') }),
          h(Button, { size: 'sm', icon: icon(copied ? 'check' : 'copy', 14), onClick: () => void copyAuto() }, copied ? t('common.copied') : t('common.copy')),
          h(
            Button,
            {
              size: 'sm',
              variant: 'ghost',
              onClick: () => {
                setAutoToken(null);
                setCopied(false);
              },
            },
            t('common.dismiss'),
          ),
        ),
      ),
  );
}

/* -------------------------------------------------------------------------- */
/* Voice direct tools                                                          */
/* -------------------------------------------------------------------------- */

type DirectToolsCatalogState =
  | { phase: 'loading' }
  | { phase: 'ready'; catalog: DirectToolCatalog }
  | { phase: 'unsupported'; detail: string | null }
  | { phase: 'not-ready'; detail: string | null }
  | { phase: 'error'; code: string; message: string | null };

const DIRECT_TOOL_BADGE_TONES: Readonly<Record<DirectToolBadgeKind, 'danger' | 'warn' | 'info' | 'idle'>> = {
  write: 'danger',
  riskUnknown: 'warn',
  heavy: 'warn',
  newTool: 'info',
  unavailable: 'danger',
  builtinExcluded: 'idle',
  notEffective: 'warn',
  renamed: 'info',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * "语音直供工具" card: the owner picks which local tools MOSS may call
 * directly. Tools are grouped by source; every checkbox only edits the local
 * draft and Save submits `{ directTools: {...} }` through `settings.set`.
 * Risk / heavy / new-tool badges are hints; a checked row can always be
 * unchecked (ghost / unavailable / excluded / new rows included), while an
 * unchecked row needs `available && !builtinExcluded`. Only a settings view
 * without a `directTools` block or an explicit unknown-endpoint/not-found RPC
 * answer is "not supported"; other catalog failures show an error + retry,
 * and `listerReady:false` is its own "not ready" state.
 */
function DirectToolsCard({ api, store, t, reload, settings }: CardProps & { settings: SettingsView | null }): ReactElement {
  const config = readDirectToolsSettings(settings);
  const configFingerprint = config === null ? null : JSON.stringify(config);
  const [draft, setDraft] = React.useState<DirectToolsSettings | null>(config);
  const [timeoutText, setTimeoutText] = React.useState(() => (config === null ? '' : String(config.timeoutMs)));
  const [maxOutputText, setMaxOutputText] = React.useState(() => (config === null ? '' : String(config.maxOutputCodePoints)));
  const [catalogState, setCatalogState] = React.useState<DirectToolsCatalogState>({ phase: 'loading' });
  const [busy, setBusy] = React.useState<'save' | 'review' | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);
  const [bulkNotices, setBulkNotices] = React.useState<Record<string, number>>({});
  // Group folding is view-only local state keyed by group.key; every group
  // starts collapsed, including groups that already have checked tools.
  const [expandedGroups, setExpandedGroups] = React.useState<Record<string, boolean>>({});
  // Per-group "show all" switch for groups longer than the 10-row preview.
  const [showAllGroups, setShowAllGroups] = React.useState<Record<string, boolean>>({});
  const seededFingerprint = React.useRef<string | null>(configFingerprint);
  // 'full' (normal Save) re-seeds the whole draft from the fresh Host view.
  // 'reviewed' (「我已评审当前工具」) only adopts the reviewed list so other
  // unsaved draft edits survive that bookkeeping save.
  const syncMode = React.useRef<'full' | 'reviewed' | null>(null);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Re-seed the draft when a fresh settings view arrives. Local edits never
  // change the fingerprint, so they are kept until a Save/Review succeeds.
  React.useEffect(() => {
    if (config === null || configFingerprint === null) return;
    if (seededFingerprint.current === configFingerprint) return;
    const mode = syncMode.current;
    syncMode.current = null;
    seededFingerprint.current = configFingerprint;
    if (mode === 'reviewed') {
      setDraft((current) => (current === null ? config : { ...current, reviewed: config.reviewed }));
      return;
    }
    setDraft(config);
    setTimeoutText(String(config.timeoutMs));
    setMaxOutputText(String(config.maxOutputCodePoints));
  }, [configFingerprint]);

  const loadCatalog = React.useCallback(async (): Promise<void> => {
    setCatalogState((current) => (current.phase === 'ready' ? current : { phase: 'loading' }));
    let result: ApiResult<unknown>;
    try {
      result = typeof api.directToolsCatalog === 'function'
        ? await api.directToolsCatalog()
        : { ok: false, code: 'moss-concertante/unknown-endpoint', message: 'directTools.catalog is not available' };
    } catch (error) {
      result = { ok: false, code: 'transport', message: errorMessage(error) };
    }
    if (!mounted.current) return;
    if (!result.ok) {
      // Only an explicit unknown-endpoint / not-found answer means the Host
      // version does not support the catalog. Transport, cancellation, timeout
      // and internal errors are retryable errors.
      if (isDirectToolsCatalogUnsupportedCode(result.code)) {
        setCatalogState({ phase: 'unsupported', detail: result.message });
      } else {
        setCatalogState({ phase: 'error', code: result.code, message: result.message });
      }
      return;
    }
    const catalog = normalizeDirectToolCatalog(result.value);
    if (catalog === null) {
      setCatalogState({ phase: 'error', code: 'invalid-shape', message: null });
      return;
    }
    if (!catalog.listerReady) {
      setCatalogState({
        phase: 'not-ready',
        detail: typeof catalog.listerError === 'string' && catalog.listerError.length > 0 ? catalog.listerError : null,
      });
      return;
    }
    setCatalogState({ phase: 'ready', catalog });
  }, [api]);

  React.useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const catalog = catalogState.phase === 'ready' ? catalogState.catalog : null;
  const groups = React.useMemo(() => (catalog === null ? [] : groupDirectTools(catalog.entries)), [catalog]);

  if (settings === null) {
    return h(
      Card,
      { title: t('settings.directTools.title'), description: t('settings.directTools.desc') },
      h(Empty, {}, t('common.loading')),
    );
  }

  if (draft === null) {
    // Older Host: the settings view carries no `directTools` block at all.
    return h(
      Card,
      { title: t('settings.directTools.title'), description: t('settings.directTools.desc') },
      h(Banner, { tone: 'warn' }, t('settings.directTools.unsupported')),
    );
  }

  const editable = draft.enabled && busy === null;
  const counts = catalog === null ? null : directToolCounts(catalog, draft.tools);
  const groupKeys = groups.map((group) => group.key);
  const allGroupsExpanded = areAllDirectToolGroupsExpanded(groupKeys, expandedGroups);
  const limitExceeded = directToolLimitExceeded(draft.tools.length);
  const timeoutValue = parseDirectToolInteger(timeoutText, DIRECT_TOOLS_TIMEOUT_RANGE);
  const maxOutputValue = parseDirectToolInteger(maxOutputText, DIRECT_TOOLS_MAX_OUTPUT_RANGE);
  const timeoutError = timeoutText.trim().length > 0 && timeoutValue === null ? t('settings.directTools.timeoutInvalid') : undefined;
  const maxOutputError = maxOutputText.trim().length > 0 && maxOutputValue === null ? t('settings.directTools.maxOutputInvalid') : undefined;

  const patchDraft = (next: Partial<DirectToolsSettings>): void => {
    setDraft((current) => (current === null ? current : { ...current, ...next }));
  };

  // Tool-list edits always derive from the latest draft, so two events
  // dispatched before a re-render compose instead of overwriting each other.
  const patchTools = (transform: (tools: string[]) => string[]): void => {
    setDraft((current) => (current === null ? current : { ...current, tools: transform(current.tools) }));
  };

  const selectAll = (groupEntries: readonly DirectToolCatalogEntry[], key: string): void => {
    const skipped = bulkSelectGroup(groupEntries, draft.tools).skipped;
    patchTools((tools) => bulkSelectGroup(groupEntries, tools).tools);
    setBulkNotices((current) => ({ ...current, [key]: skipped }));
  };

  const clearGroup = (groupEntries: readonly { name: string }[], key: string): void => {
    patchTools((tools) => clearGroupSelection(groupEntries, tools));
    setBulkNotices((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const save = async (): Promise<void> => {
    const timeoutMs = parseDirectToolInteger(timeoutText, DIRECT_TOOLS_TIMEOUT_RANGE);
    if (timeoutMs === null) {
      setMessage({ tone: 'danger', text: t('settings.directTools.timeoutInvalid') });
      return;
    }
    const maxOutputCodePoints = parseDirectToolInteger(maxOutputText, DIRECT_TOOLS_MAX_OUTPUT_RANGE);
    if (maxOutputCodePoints === null) {
      setMessage({ tone: 'danger', text: t('settings.directTools.maxOutputInvalid') });
      return;
    }
    setBusy('save');
    setMessage(null);
    // Checking a tool by hand counts as reviewing it; untouched new tools keep
    // their newTool flag. The Host merges this with its own reviewed list.
    const reviewed = mergeReviewedTools(draft.reviewed, draft.tools);
    const patch = buildDirectToolsPatch({ ...draft, reviewed, timeoutMs, maxOutputCodePoints });
    let result: ApiResult<SettingsUpdateResult>;
    try {
      result = await store.run('settings.set', () => api.setSettings({ directTools: patch }));
    } catch (error) {
      result = { ok: false, code: 'transport', message: errorMessage(error) };
    }
    if (result.ok) {
      // Apply the normalized draft immediately, then sync with the Host's
      // fresh settings view and refreshed catalog.
      setDraft(patch);
      setTimeoutText(String(patch.timeoutMs));
      setMaxOutputText(String(patch.maxOutputCodePoints));
      syncMode.current = 'full';
      await reload('settings');
      await loadCatalog();
    }
    if (!mounted.current) return;
    setBusy(null);
    if (result.ok) {
      setBulkNotices({});
      setMessage({ tone: 'success', text: t('settings.directTools.saved') });
    } else {
      setMessage({ tone: 'danger', text: t('settings.saveFailed', { message: result.message }) });
    }
  };

  /**
   * 「我已评审当前工具」: mark every real name in the current catalog as
   * reviewed. Only `{ reviewed }` is submitted; unsaved draft edits (checks,
   * timeout text, hide switch) are preserved across the settings reload.
   */
  const markReviewed = async (): Promise<void> => {
    if (catalog === null) return;
    const reviewed = mergeReviewedTools(draft.reviewed, catalog.entries.map((entry) => entry.name));
    setBusy('review');
    setMessage(null);
    let result: ApiResult<SettingsUpdateResult>;
    try {
      result = await store.run('settings.set', () => api.setSettings({ directTools: { reviewed } }));
    } catch (error) {
      result = { ok: false, code: 'transport', message: errorMessage(error) };
    }
    if (result.ok) {
      setDraft((current) => (current === null ? current : { ...current, reviewed }));
      syncMode.current = 'reviewed';
      await reload('settings');
      await loadCatalog();
    }
    if (!mounted.current) return;
    setBusy(null);
    if (result.ok) {
      setBulkNotices({});
      setMessage({ tone: 'success', text: t('settings.directTools.reviewedSaved', { count: catalog.entries.length }) });
    } else {
      setMessage({ tone: 'danger', text: t('settings.saveFailed', { message: result.message }) });
    }
  };

  return h(
    Card,
    { title: t('settings.directTools.title'), description: t('settings.directTools.desc') },
    h(
      'div',
      {
        className: 'mlg-direct-tools',
        'data-enabled': draft.enabled ? 'true' : 'false',
        'data-disabled': draft.enabled ? 'false' : 'true',
      },
      h(
        'div',
        { className: 'mlg-row mlg-wrap mlg-direct-master' },
        h(Switch, {
          id: 'mlg-direct-enabled',
          checked: draft.enabled,
          disabled: busy !== null,
          label: t('settings.directTools.enable'),
          onChange: (next: boolean) => patchDraft({ enabled: next }),
        }),
        h('span', null, t('settings.directTools.enable')),
      ),
      h('div', { className: 'mlg-small mlg-secondary' }, t('settings.directTools.enableHint')),
      draft.enabled ? null : h(Banner, { tone: 'info' }, t('settings.directTools.disabledNotice')),
      h(
        'div',
        { className: 'mlg-direct-body', 'data-disabled': draft.enabled ? 'false' : 'true' },
        counts === null
          ? null
          : h(
            'div',
            { className: 'mlg-direct-summary' },
            h(
              'span',
              { className: 'mlg-small mlg-secondary' },
              draft.enabled
                ? t('settings.directTools.count', { checked: counts.enabled, total: counts.total })
                : t('settings.directTools.countDisabled', { checked: counts.enabled }),
            ),
            h(
              'div',
              { className: 'mlg-row mlg-wrap' },
              groups.length === 0
                ? null
                : h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'ghost',
                    onClick: () => setExpandedGroups((current) => toggleAllDirectToolGroups(groupKeys, current)),
                  },
                  allGroupsExpanded ? t('settings.directTools.collapseAll') : t('settings.directTools.expandAll'),
                ),
              h(
                Button,
                {
                  size: 'sm',
                  busy: busy === 'review',
                  disabled: busy !== null,
                  onClick: () => void markReviewed(),
                },
                t('settings.directTools.markReviewed'),
              ),
            ),
          ),
        limitExceeded
          ? h(Banner, { tone: 'warn' }, t('settings.directTools.limitExceeded', {
            enabled: draft.tools.length,
            control: DIRECT_TOOL_CONTROL_TOOL_COUNT,
            limit: DIRECT_TOOL_MOSS_LIMIT,
          }))
          : null,
        catalogState.phase === 'loading'
          ? h(Empty, {}, t('common.loading'))
          : catalogState.phase === 'unsupported'
            ? h(
              'div',
              { className: 'mlg-direct-unsupported' },
              h(Banner, { tone: 'warn' }, t('settings.directTools.unsupported')),
              catalogState.detail === null || catalogState.detail.length === 0
                ? null
                : h('div', { className: 'mlg-small mlg-muted' }, t('settings.directTools.unsupportedDetail', { message: catalogState.detail })),
            )
            : catalogState.phase === 'not-ready'
              ? h(
                'div',
                { className: 'mlg-direct-unsupported' },
                h(
                  Banner,
                  { tone: 'warn' },
                  catalogState.detail === null
                    ? t('settings.directTools.listerNotReady')
                    : t('settings.directTools.listerNotReadyDetail', { message: catalogState.detail }),
                ),
                h('div', { className: 'mlg-row' }, h(Button, { size: 'sm', disabled: busy !== null, onClick: () => void loadCatalog() }, t('common.retry'))),
              )
              : catalogState.phase === 'error'
                ? h(
                  'div',
                  { className: 'mlg-direct-unsupported' },
                  h(
                    Banner,
                    { tone: 'danger' },
                    catalogState.code === 'timeout'
                      ? t('settings.directTools.catalogTimeout')
                      : t('settings.directTools.catalogError', {
                        message: catalogState.message !== null && catalogState.message.length > 0
                          ? catalogState.message
                          : t('settings.directTools.catalogInvalid'),
                      }),
                  ),
                  h('div', { className: 'mlg-row' }, h(Button, { size: 'sm', disabled: busy !== null, onClick: () => void loadCatalog() }, t('common.retry'))),
                )
                : catalog === null
                  ? null
                  : h(
                    'div',
                    { className: 'mlg-direct-catalog' },
                    catalog.droppedEntries !== undefined && catalog.droppedEntries > 0
                      ? h(Banner, { tone: 'warn' }, t('settings.directTools.entriesTruncated', {
                        limit: DIRECT_TOOLS_MAX_CATALOG_ENTRIES,
                        count: catalog.droppedEntries,
                      }))
                      : null,
                    isDirectToolsFirstRun(catalog, draft.reviewed)
                      ? h(Banner, { tone: 'info' }, t('settings.directTools.firstRunHint'))
                      : null,
                    groups.length === 0
                      ? h(Empty, {}, t('settings.directTools.empty'))
                      : groups.map((group, index) => {
                        const expanded = isDirectToolGroupExpanded(expandedGroups, group.key);
                        const showAll = showAllGroups[group.key] === true;
                        const bodyId = `mlg-direct-group-${index}-body`;
                        const checkedCount = group.entries.reduce(
                          (count, entry) => count + (draft.tools.includes(entry.name) ? 1 : 0),
                          0,
                        );
                        const visibleEntries = visibleDirectToolGroupEntries(group.entries, showAll);
                        const hasMoreEntries = group.entries.length > DIRECT_TOOL_GROUP_ROW_LIMIT;
                        return h(
                          'div',
                          {
                            key: group.key,
                            className: 'mlg-direct-group',
                            'data-group-kind': group.kind,
                            'data-group-source': group.sourceName,
                            'data-expanded': expanded ? 'true' : 'false',
                          },
                          h(
                            'div',
                            { className: 'mlg-direct-group-head' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'mlg-collapse-toggle mlg-direct-group-toggle',
                                'aria-expanded': expanded,
                                'aria-controls': bodyId,
                                title: t(expanded ? 'settings.directTools.collapseGroup' : 'settings.directTools.expandGroup', {
                                  group: directToolGroupTitle(group, t),
                                }),
                                onClick: () => setExpandedGroups((current) => toggleDirectToolGroupExpanded(current, group.key)),
                              },
                              h(
                                'span',
                                { className: 'mlg-direct-group-toggle-text' },
                                `${directToolGroupTitle(group, t)} · ${t('settings.directTools.groupCount', {
                                  checked: checkedCount,
                                  total: group.entries.length,
                                })}`,
                              ),
                              h('span', { className: 'mlg-collapse-arrow', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
                            ),
                          ),
                          h(
                            'div',
                            {
                              id: bodyId,
                              className: 'mlg-direct-group-body',
                              hidden: !expanded,
                              'data-expanded': expanded ? 'true' : 'false',
                            },
                            expanded
                              ? [
                                h(
                                  'div',
                                  { key: 'actions', className: 'mlg-direct-group-actions' },
                                  h(Button, { size: 'sm', disabled: !editable, onClick: () => selectAll(group.entries, group.key) }, t('settings.directTools.bulk.select')),
                                  h(
                                    Button,
                                    { size: 'sm', variant: 'ghost', disabled: !editable, onClick: () => clearGroup(group.entries, group.key) },
                                    t('settings.directTools.bulk.clear'),
                                  ),
                                ),
                                bulkNotices[group.key] === undefined
                                  ? null
                                  : h(
                                    'div',
                                    { key: 'bulk-notice', className: 'mlg-small mlg-secondary mlg-direct-bulk-notice', role: 'status' },
                                    t('settings.directTools.bulk.skipped', { count: bulkNotices[group.key] }),
                                  ),
                                ...visibleEntries.map((entry) => {
                        const checked = draft.tools.includes(entry.name);
                        const toggleable = isDirectToolToggleable(entry, checked);
                        const rowDisabled = !toggleable || !editable;
                        const badges = directToolBadges(entry, { checked, masterEnabled: draft.enabled, translate: t });
                        const displayName = entry.renamed ? entry.mossName : entry.name;
                        const description = truncateDirectToolDescription(entry.description, DIRECT_TOOL_DESCRIPTION_MAX_CHARS);
                        const details = badges
                          .map((badge) => {
                            const label = t(badge.labelKey);
                            const text = badge.detail !== null && badge.detail.length > 0
                              ? badge.detail
                              : (badge.detailKey === undefined ? '' : t(badge.detailKey));
                            return { badge, label, text };
                          })
                          .filter((item) => item.text.length > 0 && item.text !== item.label);
                        return h(
                          'label',
                          {
                            key: entry.name,
                            className: 'mlg-check-row mlg-direct-row',
                            'data-tool': entry.name,
                            'data-disabled': rowDisabled ? 'true' : 'false',
                            title: toggleable
                              ? undefined
                              : (entry.builtinExcluded
                                ? entry.builtinExcludedReason
                                : (directToolUnavailableReason(entry.unavailableReason, t) ?? undefined)),
                          },
                          h('input', {
                            type: 'checkbox',
                            checked,
                            disabled: rowDisabled,
                            'aria-label': displayName,
                            onChange: createToolToggleHandler(entry, toggleable, patchTools),
                          }),
                          h(
                            'span',
                            { className: 'mlg-direct-row-main' },
                            h(
                              'span',
                              { className: 'mlg-direct-row-name' },
                              h('span', { className: 'mlg-mono mlg-direct-name' }, displayName),
                              entry.renamed
                                ? h('span', { className: 'mlg-small mlg-muted' }, t('settings.directTools.originalName', { name: entry.name }))
                                : null,
                            ),
                            badges.length === 0
                              ? null
                              : h(
                                'span',
                                { className: 'mlg-direct-badges' },
                                ...badges.map((badge) => h(Tag, { key: badge.kind, tone: DIRECT_TOOL_BADGE_TONES[badge.kind] }, t(badge.labelKey))),
                              ),
                            h(
                              'span',
                              { className: 'mlg-direct-desc', title: description.truncated && entry.description.length > 0 ? entry.description : undefined },
                              description.text.length === 0 ? t('settings.directTools.noDescription') : description.text,
                            ),
                            ...details.map((item) =>
                              h(
                                'span',
                                { key: `${item.badge.kind}:detail`, className: 'mlg-direct-reason' },
                                t('settings.directTools.reasonLine', { label: item.label, detail: item.text }),
                              ),
                            ),
                          ),
                        );
                                }),
                                hasMoreEntries
                                  ? h(
                                    Button,
                                    {
                                      key: 'more',
                                      size: 'sm',
                                      variant: 'ghost',
                                      className: 'mlg-direct-more',
                                      onClick: () => setShowAllGroups((current) => ({ ...current, [group.key]: !showAll })),
                                    },
                                    showAll
                                      ? t('settings.directTools.showLess')
                                      : t('settings.directTools.showAll', { count: group.entries.length }),
                                  )
                                  : null,
                              ]
                              : null,
                          ),
                        );
                      }),
                  ),
        h(
          'div',
          { className: 'mlg-grid-2' },
          h(
            Field,
            {
              label: t('settings.directTools.timeout'),
              htmlFor: 'mlg-direct-timeout',
              hint: t('settings.directTools.timeoutHint'),
              error: timeoutError,
            },
            h(TextInput, {
              id: 'mlg-direct-timeout',
              type: 'number',
              min: DIRECT_TOOLS_TIMEOUT_RANGE.min,
              max: DIRECT_TOOLS_TIMEOUT_RANGE.max,
              step: 100,
              value: timeoutText,
              disabled: !editable,
              onChange: setTimeoutText,
            }),
          ),
          h(
            Field,
            {
              label: t('settings.directTools.maxOutput'),
              htmlFor: 'mlg-direct-max-output',
              hint: t('settings.directTools.maxOutputHint'),
              error: maxOutputError,
            },
            h(TextInput, {
              id: 'mlg-direct-max-output',
              type: 'number',
              min: DIRECT_TOOLS_MAX_OUTPUT_RANGE.min,
              max: DIRECT_TOOLS_MAX_OUTPUT_RANGE.max,
              step: 100,
              value: maxOutputText,
              disabled: !editable,
              onChange: setMaxOutputText,
            }),
          ),
        ),
        h(
          'div',
          { className: 'mlg-row mlg-wrap' },
          h(Switch, {
            id: 'mlg-direct-hide-agent',
            checked: draft.hideDedicatedAgent,
            disabled: !editable,
            label: t('settings.directTools.hideDedicatedAgent'),
            onChange: (next: boolean) => patchDraft({ hideDedicatedAgent: next }),
          }),
          h('span', null, t('settings.directTools.hideDedicatedAgent')),
        ),
        h('div', { className: 'mlg-small mlg-secondary' }, t('settings.directTools.hideDedicatedAgentHint')),
      ),
      h(
        'div',
        { className: 'mlg-row' },
        h(Button, { variant: 'primary', busy: busy === 'save', disabled: busy !== null, onClick: () => void save() }, t('settings.directTools.save')),
      ),
      h(Feedback, { message }),
    ),
  );
}

/* -------------------------------------------------------------------------- */
/* Voice profile                                                               */
/* -------------------------------------------------------------------------- */

interface VoiceState {
  voices: VoiceOption[];
  /** True once a `voices.list` page was loaded (even an empty one). */
  loaded: boolean;
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadError: string | null;
  verifying: boolean;
  verified: string | null;
  failures: Record<string, string>;
  hint: Message | null;
}

const INITIAL_VOICE_STATE: VoiceState = {
  voices: [],
  loaded: false,
  cursor: null,
  hasMore: false,
  loading: false,
  loadError: null,
  verifying: false,
  verified: null,
  failures: {},
  hint: null,
};

/* -------------------------------------------------------------------------- */
/* Voice preview playback (settings page)                                     */
/* -------------------------------------------------------------------------- */

type PreviewAudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function previewAudioContextCtor(): PreviewAudioContextCtor | null {
  const scope = globalThis as unknown as { AudioContext?: PreviewAudioContextCtor; webkitAudioContext?: PreviewAudioContextCtor };
  if (typeof scope.AudioContext === 'function') return scope.AudioContext;
  if (typeof scope.webkitAudioContext === 'function') return scope.webkitAudioContext;
  return null;
}

/** Generation-guarded resources of the settings-page preview player. */
interface VoicePreviewController {
  generation: number;
  abort: AbortController | null;
  context: AudioContext | null;
  source: AudioBufferSourceNode | null;
}

function createVoicePreviewController(): VoicePreviewController {
  return { generation: 0, abort: null, context: null, source: null };
}

/** Stop the current buffer source and close the preview AudioContext (keeps generation/abort bookkeeping). */
function releasePreviewAudio(controller: VoicePreviewController): void {
  const source = controller.source;
  controller.source = null;
  if (source !== null) {
    try {
      source.onended = null;
    } catch {
      /* ignore */
    }
    try {
      source.stop();
    } catch {
      /* already stopped */
    }
    try {
      source.disconnect();
    } catch {
      /* already disconnected */
    }
  }
  const context = controller.context;
  controller.context = null;
  if (context !== null) {
    try {
      const closing = context.close();
      if (closing !== undefined && typeof closing.catch === 'function') closing.catch(() => undefined);
    } catch {
      /* ignore */
    }
  }
}

/** Cancel any in-flight preview RPC and release playback; bumps the generation so late results are ignored. */
function cancelVoicePreview(controller: VoicePreviewController): void {
  controller.generation += 1;
  const abort = controller.abort;
  controller.abort = null;
  if (abort !== null) {
    try {
      abort.abort();
    } catch {
      /* ignore */
    }
  }
  releasePreviewAudio(controller);
}

/** decodeAudioData as a promise, tolerating the legacy callback form; a private buffer copy is passed in. */
function decodePreviewAudio(context: AudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const succeed = (buffer: AudioBuffer): void => {
      if (settled) return;
      settled = true;
      resolve(buffer);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    try {
      const legacy = context.decodeAudioData as (
        data: ArrayBuffer,
        success?: (buffer: AudioBuffer) => void,
        failure?: (error: unknown) => void,
      ) => Promise<AudioBuffer> | undefined;
      const maybe = legacy.call(context, bytes, succeed, fail);
      if (maybe !== undefined && maybe !== null && typeof maybe.then === 'function') maybe.then(succeed, fail);
    } catch (error) {
      fail(error);
    }
  });
}

interface PreviewState {
  phase: 'idle' | 'loading' | 'playing';
  /** Voice the current load/playback belongs to, or null when idle. */
  voiceId: string | null;
  error: string | null;
}

const INITIAL_PREVIEW_STATE: PreviewState = { phase: 'idle', voiceId: null, error: null };

function ProfileCard({ api, store, t, settings }: CardProps & { settings: SettingsView | null }): ReactElement {
  const snapshot = useStore(store);
  const profile = settings?.settings.profile;
  const limits: ProfileLimits | undefined = settings?.profileLimits;
  // Seeded through the defensive normalizer: numbers outside the Host-reported
  // range are clamped and a legacy `volume` field is never back-filled.
  const [draft, setDraft] = React.useState<VoiceProfile | null>(
    profile === undefined ? null : normalizeProfile(profile, settings?.profileLimits),
  );
  const [aliasesText, setAliasesText] = React.useState(() => joinList(profile?.aliases ?? []));
  // Raw text of the audio-lead number input (null draft value = follow the default).
  const [leadText, setLeadText] = React.useState(() => (profile?.deliveryLeadMs == null ? '' : String(profile.deliveryLeadMs)));
  const [voice, setVoice] = React.useState<VoiceState>(INITIAL_VOICE_STATE);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  // Voice preview: the sentence is local-only state (never saved with the profile);
  // the audio is decoded and played in memory and never written to disk.
  const [previewText, setPreviewText] = React.useState(VOICE_PREVIEW_DEFAULT_TEXT);
  const [preview, setPreview] = React.useState<PreviewState>(INITIAL_PREVIEW_STATE);
  const previewRef = React.useRef<VoicePreviewController | null>(null);
  // Stable for the component's lifetime. Initialized lazily from the render body
  // (not only from the useRef argument) so it also works with minimal hook
  // runtimes that ignore object initial values.
  const previewController: VoicePreviewController = previewRef.current ?? (previewRef.current = createVoicePreviewController());
  const initialized = React.useRef(profile !== undefined);

  // Stop playback / abort an in-flight preview RPC when the card unmounts.
  React.useEffect(() => () => {
    cancelVoicePreview(previewController);
  }, []);

  React.useEffect(() => {
    if (initialized.current || profile === undefined) return;
    initialized.current = true;
    const seeded = normalizeProfile(profile, settings?.profileLimits);
    setDraft(seeded);
    setAliasesText(joinList(profile.aliases));
    setLeadText(seeded.deliveryLeadMs === null ? '' : String(seeded.deliveryLeadMs));
  }, [profile]);

  if (draft === null || limits === undefined) return h(Empty, {}, t('common.loading'));

  const patch = (next: Partial<VoiceProfile>): void => setDraft((current) => (current === null ? current : { ...current, ...next }));
  const issues: ProfileIssue[] = profileIssues({ ...draft, aliases: parseList(aliasesText, limits.aliasMaxCount, limits.aliasMaxChars).values }, limits);
  const issueText = (issue: ProfileIssue): string => {
    const field = t(`settings.profile.${issue.field}` as DictKey);
    switch (issue.code) {
      case 'too-long':
        return t('settings.profile.issue.tooLong', { field, max: issue.max });
      case 'range':
        return t('settings.profile.issue.range', { field, min: issue.min, max: issue.max });
      case 'too-many':
        return t('settings.profile.issue.tooMany', { max: issue.max });
      default:
        return t('settings.profile.issue.aliasTooLong', { max: issue.max });
    }
  };
  const issueOf = (field: ProfileField): string | undefined => {
    const found = issues.find((issue) => issue.field === field);
    return found === undefined ? undefined : issueText(found);
  };

  const save = async (): Promise<void> => {
    const aliases = parseList(aliasesText, limits.aliasMaxCount, limits.aliasMaxChars).values;
    const candidate: VoiceProfile = { ...draft, aliases };
    const problems = profileIssues(candidate, limits);
    if (problems.length > 0) {
      setMessage({ tone: 'danger', text: problems.map(issueText).join('; ') });
      return;
    }
    setBusy(true);
    setMessage(null);
    const result = await store.run('settings.set', () => api.setSettings({ profile: candidate }));
    setBusy(false);
    setMessage(
      result.ok
        ? { tone: 'success', text: result.value.requiresRestart ? t('settings.restartNotice') : t('settings.profile.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  const loadVoices = async (after: string | null): Promise<void> => {
    setVoice((current) => ({ ...current, loading: true, loadError: null }));
    const result = await api.listVoices(after === null ? { limit: 100 } : { limit: 100, after });
    if (!result.ok) {
      setVoice((current) => ({ ...current, loading: false, loadError: result.message }));
      return;
    }
    setVoice((current) => ({
      ...current,
      loading: false,
      loaded: true,
      voices: [...current.voices, ...result.value.data.filter((option: VoiceOption) => !current.voices.some((known) => known.id === option.id))],
      cursor: result.value.next_cursor,
      hasMore: result.value.has_more && result.value.next_cursor !== null,
    }));
  };

  const callState = snapshot.state?.state ?? 'idle';
  const canVerify = callState === 'attached' || callState === 'paused';

  const verify = async (): Promise<void> => {
    if (draft.voiceId.length === 0) return;
    setVoice((current) => ({ ...current, verifying: true, hint: null, verified: null }));
    const result = await api.verifyVoice(draft.voiceId);
    if (!result.ok) {
      setVoice((current) => ({ ...current, verifying: false, hint: { tone: 'danger', text: t('common.error', { message: result.message }) } }));
      return;
    }
    const verification = result.value;
    if (verification.ok) {
      setVoice((current) => {
        const failures = { ...current.failures };
        delete failures[draft.voiceId];
        return {
          ...current,
          verifying: false,
          verified: draft.voiceId,
          failures,
          hint: { tone: 'success', text: t('settings.profile.voiceVerified', { voiceId: draft.voiceId }) },
        };
      });
      return;
    }
    const reason = verification.message ?? verification.code;
    setVoice((current) => ({
      ...current,
      verifying: false,
      failures: { ...current.failures, [draft.voiceId]: reason },
      hint: { tone: 'danger', text: t('settings.profile.voiceVerifyFailed', { message: reason }) },
    }));
  };

  // Dropdown rows: every loaded voice by name, plus the current selection when
  // the list does not contain it. The selection is never shown as a bare
  // UUID: before the list is loaded it is a placeholder, afterwards
  // "custom voice (short id)".
  const selectedListed = voice.voices.some((option) => option.id === draft.voiceId);
  const voiceLabel = (id: string): string => voiceOptionLabel(id, voice.voices, voice.loaded, t).text;
  const voiceRow = (id: string, key: string): ReactElement => {
    const failed = voice.failures[id];
    const label = voiceLabel(id);
    return h(
      'option',
      { key, value: id, disabled: failed !== undefined },
      failed === undefined ? label : `${label} (${t('settings.profile.voiceUnavailable')})`,
    );
  };

  /* ------------------------------ voice preview ------------------------------ */

  const previewReady = draft.voiceId.length > 0 && normalizePreviewText(previewText) !== null;
  const previewLoading = preview.phase === 'loading';
  const previewPlaying = preview.phase === 'playing' && preview.voiceId === draft.voiceId;

  /** Stop playback and clear the preview status (also cancels an in-flight preview RPC). */
  const stopPreview = (): void => {
    cancelVoicePreview(previewController);
    setPreview(INITIAL_PREVIEW_STATE);
  };

  /**
   * Synthesize the preview through the owner-only `voices.preview` RPC, decode
   * the returned mp3 in memory and play it through an AudioContext. The
   * context is created synchronously inside the click handler so autoplay
   * policy permits playback once the RPC resolves. `generation` guards against
   * stale results after stop / voice change / unmount.
   */
  const startPreview = async (): Promise<void> => {
    const voiceId = draft.voiceId;
    const text = normalizePreviewText(previewText);
    if (voiceId.length === 0 || text === null) return;
    const Ctor = previewAudioContextCtor();
    if (Ctor === null) {
      cancelVoicePreview(previewController);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText('unsupported', undefined, t) });
      return;
    }
    cancelVoicePreview(previewController);
    const controller = previewController;
    const generation = controller.generation;
    let context: AudioContext;
    try {
      context = new Ctor();
      controller.context = context;
      if (context.state === 'suspended' && typeof context.resume === 'function') {
        const resuming = context.resume();
        if (resuming !== undefined && typeof resuming.catch === 'function') resuming.catch(() => undefined);
      }
    } catch (error) {
      releasePreviewAudio(controller);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText('playback-failed', error instanceof Error ? error.message : undefined, t) });
      return;
    }
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    controller.abort = abort;
    setPreview({ phase: 'loading', voiceId, error: null });
    let result: ApiResult<VoicePreviewResult>;
    try {
      result = await api.previewVoice(voiceId, text, abort?.signal);
    } catch (error) {
      if (generation !== controller.generation) return;
      controller.abort = null;
      releasePreviewAudio(controller);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText('tts-failed', error instanceof Error ? error.message : undefined, t) });
      return;
    }
    if (generation !== controller.generation) return;
    controller.abort = null;
    if (!result.ok) {
      releasePreviewAudio(controller);
      if (result.code === 'cancelled' || result.code === 'moss-concertante/cancelled') {
        setPreview(INITIAL_PREVIEW_STATE);
        return;
      }
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText(result.code, result.message, t) });
      return;
    }
    const decoded = decodeBase64Audio(result.value.audioBase64);
    if (!decoded.ok) {
      releasePreviewAudio(controller);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText(decoded.code, undefined, t) });
      return;
    }
    let buffer: AudioBuffer;
    try {
      if (context.state === 'suspended' && typeof context.resume === 'function') await context.resume();
      if (generation !== controller.generation) return;
      // decodeAudioData may detach the input buffer: hand it this private copy.
      buffer = await decodePreviewAudio(context, decoded.buffer.slice(0));
    } catch (error) {
      if (generation !== controller.generation) return;
      releasePreviewAudio(controller);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText('invalid-audio', error instanceof Error ? error.message : undefined, t) });
      return;
    }
    if (generation !== controller.generation) return;
    try {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      controller.source = source;
      source.onended = () => {
        if (generation !== controller.generation) return;
        releasePreviewAudio(controller);
        setPreview(INITIAL_PREVIEW_STATE);
      };
      source.start();
      setPreview({ phase: 'playing', voiceId, error: null });
    } catch (error) {
      if (generation !== controller.generation) return;
      releasePreviewAudio(controller);
      setPreview({ phase: 'idle', voiceId: null, error: previewErrorText('playback-failed', error instanceof Error ? error.message : undefined, t) });
    }
  };

  const togglePreview = (): void => {
    if (previewLoading) return;
    if (previewPlaying) {
      stopPreview();
      return;
    }
    void startPreview();
  };

  /* --------------------------- live-call media params --------------------------- */

  const setParam = (key: MediaParamKey, next: number | null): void => {
    patch(key === 'speechRate' ? { speechRate: next } : key === 'volumeDb' ? { volumeDb: next } : { deliveryLeadMs: next });
  };

  /**
   * One live-call media parameter. The range and the step always come from the
   * Host-reported `profileLimits` (never hard-coded); without a range the
   * parameter stays on the service default and cannot be edited.
   * "Follow the service default" on = `null` (the Host does not send the
   * field) with a disabled control; off = slider + value (speech rate,
   * volume) or a number input in ms (audio lead).
   */
  const mediaParam = (key: MediaParamKey): ReactElement => {
    const range = mediaParamRange(limits, key);
    const value = draft[key];
    const follow = value === null;
    const label = t(`settings.profile.${key}` as DictKey);
    const id = `mlg-${key}`;
    const step = range === null ? 1 : mediaParamStep(key, range);
    const setFollow = (next: boolean): void => {
      if (range === null) return;
      const seed = next ? null : mediaParamSeed(key, range);
      setParam(key, seed);
      if (key === 'deliveryLeadMs') setLeadText(seed === null ? '' : String(seed));
    };
    const control = range === null
      ? h('div', { className: 'mlg-field-hint' }, t('settings.profile.mediaNoLimits'))
      : follow
        ? h(TextInput, { id, value: t('settings.profile.mediaServerDefault'), onChange: () => {}, disabled: true })
        : key === 'deliveryLeadMs'
          ? h(TextInput, {
            id,
            type: 'number',
            min: range.min,
            max: range.max,
            step,
            value: leadText,
            onChange: (text: string) => {
              setLeadText(text);
              // Keep what was typed (range issues are reported, never silently
              // clamped); a non-number blocks the save through profileIssues.
              setParam('deliveryLeadMs', parseFiniteNumber(text) ?? Number.NaN);
            },
          })
          : h(
            'div',
            { className: 'mlg-row' },
            h('input', {
              id,
              className: 'mlg-range mlg-grow',
              type: 'range',
              min: range.min,
              max: range.max,
              step,
              value: clampToRange(value, range),
              'aria-label': label,
              'aria-valuetext': formatMediaParam(key, value),
              onChange: (event: { currentTarget: HTMLInputElement }) => {
                const parsed = parseFiniteNumber(event.currentTarget.value);
                if (parsed !== null) setParam(key, clampToRange(parsed, range));
              },
            }),
            h('span', { className: 'mlg-param-value' }, formatMediaParam(key, value)),
          );
    return h(
      Field,
      {
        label,
        htmlFor: id,
        hint: range === null ? undefined : t('settings.profile.mediaRange', { min: range.min, max: range.max, step }),
        error: issueOf(key),
      },
      h(
        'div',
        { className: 'mlg-row' },
        h(Switch, {
          id: `${id}-follow`,
          checked: follow,
          disabled: range === null,
          onChange: setFollow,
          label: t('settings.profile.mediaFollowField', { field: label }),
        }),
        h('span', null, t('settings.profile.mediaFollow')),
      ),
      control,
    );
  };

  return h(
    Card,
    { title: t('settings.profile.title'), description: t('settings.profile.desc') },
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        {
          label: t('settings.profile.personaName'),
          htmlFor: 'mlg-persona-name',
          error: issueOf('personaName'),
          counter: h(Counter, { text: draft.personaName, max: limits.personaNameMaxChars, t }),
        },
        h(TextInput, { id: 'mlg-persona-name', value: draft.personaName, onChange: (value: string) => patch({ personaName: value }) }),
      ),
      h(
        Field,
        { label: t('settings.profile.aliases'), htmlFor: 'mlg-aliases', hint: t('settings.profile.aliasesHint'), error: issueOf('aliases') },
        h(TextInput, { id: 'mlg-aliases', value: aliasesText, onChange: setAliasesText }),
      ),
    ),
    h(
      Field,
      {
        label: t('settings.profile.personaPrompt'),
        htmlFor: 'mlg-persona-prompt',
        error: issueOf('personaPrompt'),
        counter: h(Counter, { text: draft.personaPrompt, max: limits.personaPromptMaxChars, t }),
      },
      h(TextArea, { id: 'mlg-persona-prompt', value: draft.personaPrompt, onChange: (value: string) => patch({ personaPrompt: value }), rows: 5 }),
    ),
    h(
      Field,
      {
        label: t('settings.profile.replyRules'),
        htmlFor: 'mlg-reply-rules',
        error: issueOf('replyRules'),
        counter: h(Counter, { text: draft.replyRules, max: limits.replyRulesMaxChars, t }),
      },
      h(TextArea, { id: 'mlg-reply-rules', value: draft.replyRules, onChange: (value: string) => patch({ replyRules: value }), rows: 5 }),
    ),
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        { label: t('settings.profile.scenarioPreset'), htmlFor: 'mlg-scenario' },
        h(
          Select,
          { id: 'mlg-scenario', value: draft.scenarioPreset, onChange: (value: string) => patch({ scenarioPreset: value as VoiceProfile['scenarioPreset'] }) },
          h('option', { value: 'normal' }, t('settings.profile.scenario.normal')),
          h('option', { value: 'eager' }, t('settings.profile.scenario.eager')),
          h('option', { value: 'cautious' }, t('settings.profile.scenario.cautious')),
        ),
      ),
      h(
        Field,
        { label: t('settings.profile.replyLanguage'), htmlFor: 'mlg-reply-language', hint: t('settings.profile.replyLanguageHint'), error: issueOf('replyLanguage') },
        h(TextInput, { id: 'mlg-reply-language', value: draft.replyLanguage, onChange: (value: string) => patch({ replyLanguage: value }) }),
      ),
    ),
    h(
      Field,
      {
        label: t('settings.profile.scenarioDescription'),
        htmlFor: 'mlg-scenario-desc',
        error: issueOf('scenarioDescription'),
        counter: h(Counter, { text: draft.scenarioDescription, max: limits.scenarioDescriptionMaxChars, t }),
      },
      h(TextArea, { id: 'mlg-scenario-desc', value: draft.scenarioDescription, onChange: (value: string) => patch({ scenarioDescription: value }), rows: 3 }),
    ),
    h(
      Field,
      {
        label: t('settings.profile.voiceId'),
        htmlFor: 'mlg-voice',
        error: issueOf('voiceId'),
        hint: voice.loadError !== null
          ? t('settings.profile.voiceListFailed', { message: voice.loadError })
          : !voice.loaded
            ? t('settings.profile.voicePending')
            : voice.voices.length === 0
              ? t('settings.profile.voiceDefault')
              : undefined,
      },
      h(
        'div',
        { className: 'mlg-row mlg-wrap' },
        h(
          'div',
          { className: 'mlg-grow' },
          h(
            Select,
            {
              id: 'mlg-voice',
              value: draft.voiceId,
              onChange: (value: string) => {
                patch({ voiceId: value });
                // A preview belongs to the previously selected voice: stop it (and discard late audio).
                if (preview.phase !== 'idle' || preview.error !== null) stopPreview();
              },
            },
            h('option', { value: '' }, t('settings.profile.voiceDefault')),
            ...voice.voices.map((option: VoiceOption) => voiceRow(option.id, option.id)),
            draft.voiceId.length > 0 && !selectedListed
              ? voiceRow(draft.voiceId, `selected:${draft.voiceId}`)
              : null,
          ),
        ),
        h(
          Button,
          {
            size: 'sm',
            busy: previewLoading,
            disabled: !previewReady && !previewPlaying,
            title: previewReady || previewPlaying ? undefined : t('settings.profile.voicePreviewNeedsVoice'),
            onClick: togglePreview,
          },
          previewLoading
            ? t('settings.profile.voicePreviewLoading')
            : previewPlaying
              ? t('settings.profile.voicePreviewStop')
              : t('settings.profile.voicePreview'),
        ),
        h(
          Button,
          { size: 'sm', busy: voice.loading, onClick: () => void loadVoices(null) },
          voice.loading ? t('settings.profile.voiceLoading') : t('settings.profile.voiceLoad'),
        ),
        voice.hasMore
          ? h(Button, { size: 'sm', disabled: voice.loading, onClick: () => void loadVoices(voice.cursor) }, t('settings.profile.voiceMore'))
          : null,
        h(
          Button,
          { size: 'sm', busy: voice.verifying, disabled: draft.voiceId.length === 0 || !canVerify, onClick: () => void verify() },
          voice.verifying ? t('settings.profile.voiceVerifying') : t('settings.profile.voiceVerify'),
        ),
      ),
      canVerify ? null : h('div', { className: 'mlg-field-hint' }, t('settings.profile.voiceVerifyNeedsCall')),
      voice.loaded && voice.voices.length === 0 ? h('div', { className: 'mlg-field-hint' }, t('settings.profile.voiceEmpty')) : null,
      voice.hint === null ? null : h(Banner, { tone: voice.hint.tone }, voice.hint.text),
      preview.error === null ? null : h(Banner, { tone: 'danger' }, preview.error),
      draft.voiceId.length === 0 && preview.error === null
        ? h('div', { className: 'mlg-field-hint' }, t('settings.profile.voicePreviewNeedsVoice'))
        : null,
    ),
    h(
      Field,
      {
        label: t('settings.profile.voicePreviewText'),
        htmlFor: 'mlg-voice-preview-text',
        hint: t('settings.profile.voicePreviewTextHint'),
        counter: h(Counter, { text: previewText, max: VOICE_PREVIEW_MAX_CHARS, t }),
      },
      h(TextInput, {
        id: 'mlg-voice-preview-text',
        value: previewText,
        disabled: previewLoading,
        onChange: (value: string) => {
          setPreviewText(clampPreviewText(value));
          if (preview.phase !== 'idle' || preview.error !== null) stopPreview();
        },
      }),
    ),
    h(
      'div',
      { className: 'mlg-field' },
      h(SectionTitle, {}, t('settings.profile.mediaTitle')),
      h('div', { className: 'mlg-small mlg-secondary' }, t('settings.profile.mediaHint')),
    ),
    h('div', { className: 'mlg-grid-2' }, mediaParam('speechRate'), mediaParam('volumeDb')),
    h(
      'div',
      { className: 'mlg-grid-2' },
      mediaParam('deliveryLeadMs'),
      h(
        Field,
        { label: t('settings.profile.memoryScope') },
        h(TextInput, { value: t('settings.profile.memoryScopeValue'), onChange: () => {}, disabled: true }),
      ),
    ),
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        { label: t('settings.profile.idleTimeoutS'), htmlFor: 'mlg-idle', error: issueOf('idleTimeoutS') },
        h(TextInput, {
          id: 'mlg-idle',
          type: 'number',
          value: String(draft.idleTimeoutS),
          onChange: (value: string) => {
            const parsed = parseFiniteNumber(value);
            if (parsed !== null) patch({ idleTimeoutS: parsed });
          },
        }),
      ),
      h(
        Field,
        { label: t('settings.profile.wakePolicy'), htmlFor: 'mlg-wake' },
        h(
          Select,
          { id: 'mlg-wake', value: draft.wakePolicy, onChange: (value: string) => patch({ wakePolicy: value as VoiceProfile['wakePolicy'] }) },
          h('option', { value: 'speech' }, t('settings.profile.wake.speech')),
          h('option', { value: 'none' }, t('settings.profile.wake.none')),
        ),
      ),
    ),
    h(
      'div',
      { className: 'mlg-grid-2' },
      h(
        Field,
        { label: t('settings.profile.outputSampleRate'), htmlFor: 'mlg-sample-rate' },
        h(
          Select,
          {
            id: 'mlg-sample-rate',
            value: String(draft.outputSampleRate),
            onChange: (value: string) => {
              const parsed = parseSampleRate(value);
              if (parsed !== null) patch({ outputSampleRate: parsed });
            },
          },
          h('option', { value: '16000' }, '16000'),
          h('option', { value: '24000' }, '24000'),
          h('option', { value: '48000' }, '48000'),
        ),
      ),
      h(
        Field,
        { label: t('settings.profile.stableUserId'), htmlFor: 'mlg-user-id', hint: t('settings.profile.stableUserIdHint'), error: issueOf('stableUserId') },
        h(TextInput, { id: 'mlg-user-id', value: draft.stableUserId, onChange: (value: string) => patch({ stableUserId: value }) }),
      ),
    ),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy, onClick: () => void save() }, t('settings.profile.save')),
    ),
    h(Feedback, { message }),
  );
}

/* -------------------------------------------------------------------------- */
/* Summarizer and receipts                                                     */
/* -------------------------------------------------------------------------- */

function SummarizerCard({ api, store, t, settings }: CardProps & { settings: SettingsView | null }): ReactElement {
  const summarizer = settings?.settings.summarizer ?? null;
  const [follow, setFollow] = React.useState(summarizer === null);
  const [provider, setProvider] = React.useState(summarizer?.provider ?? '');
  const [model, setModel] = React.useState(summarizer?.model ?? '');
  const [consent, setConsent] = React.useState(settings?.summarizerCloudConsent === true);
  const [timeline, setTimeline] = React.useState(settings?.settings.timelineReceipts !== false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);
  const initialized = React.useRef(settings !== null);

  React.useEffect(() => {
    if (initialized.current || settings === null) return;
    initialized.current = true;
    setFollow(settings.settings.summarizer === null);
    setProvider(settings.settings.summarizer?.provider ?? '');
    setModel(settings.settings.summarizer?.model ?? '');
    setConsent(settings.summarizerCloudConsent);
    setTimeline(settings.settings.timelineReceipts);
  }, [settings]);

  const save = async (): Promise<void> => {
    const next: Partial<PluginSettings> = {
      summarizer: follow ? null : { provider: provider.trim(), model: model.trim() },
      timelineReceipts: timeline,
    };
    setBusy(true);
    setMessage(null);
    const result = await store.run('settings.set', () => api.setSettings(next, consent));
    setBusy(false);
    setMessage(
      result.ok
        ? { tone: 'success', text: t('settings.summarizer.saved') }
        : { tone: 'danger', text: t('settings.saveFailed', { message: result.message }) },
    );
  };

  return h(
    Card,
    { title: t('settings.summarizer.title'), description: t('settings.summarizer.desc') },
    h(
      'div',
      { className: 'mlg-row' },
      h(Switch, { checked: follow, onChange: setFollow, label: t('settings.summarizer.follow') }),
      h('span', null, t('settings.summarizer.follow')),
    ),
    follow
      ? null
      : h(
        'div',
        { className: 'mlg-grid-2' },
        h(
          Field,
          { label: t('settings.summarizer.provider'), htmlFor: 'mlg-summarizer-provider' },
          h(TextInput, { id: 'mlg-summarizer-provider', value: provider, onChange: setProvider, placeholder: t('settings.summarizer.providerPlaceholder') }),
        ),
        h(
          Field,
          { label: t('settings.summarizer.model'), htmlFor: 'mlg-summarizer-model' },
          h(TextInput, { id: 'mlg-summarizer-model', value: model, onChange: setModel, placeholder: t('settings.summarizer.modelPlaceholder') }),
        ),
      ),
    h(
      'div',
      { className: 'mlg-row' },
      h(Switch, { checked: consent, onChange: setConsent, label: t('settings.summarizer.cloudConsent') }),
      h('span', null, t('settings.summarizer.cloudConsent')),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.summarizer.cloudConsentHint')),
    h(
      'div',
      { className: 'mlg-row' },
      h(Switch, { checked: timeline, onChange: setTimeline, label: t('settings.summarizer.timeline') }),
      h('span', null, t('settings.summarizer.timeline')),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('settings.summarizer.timelineHint')),
    h(
      'div',
      { className: 'mlg-row' },
      h(Button, { variant: 'primary', busy, onClick: () => void save() }, t('settings.summarizer.save')),
    ),
    h(Feedback, { message }),
  );
}

/* -------------------------------------------------------------------------- */
/* Section root                                                                */
/* -------------------------------------------------------------------------- */

export function createSettingsSection({ api, store, t }: SettingsDeps): (props: { close?: () => void }) => ReactNode {
  function SettingsSection(_props: { close?: () => void }): ReactNode {
    const { data, error, loading, reload } = usePageData(api);
    const shared: CardProps = { api, store, t, reload };
    return h(
      'div',
      { className: 'mlg-settings' },
      styleTag(),
      h(
        'div',
        null,
        h('h2', { className: 'mlg-settings-title' }, t('settings.title')),
        h('p', { className: 'mlg-settings-desc' }, t('settings.intro')),
      ),
      error === null ? null : h(Banner, { tone: 'danger' }, t('common.error', { message: error })),
      loading && data.settings === null ? h(Empty, {}, t('common.loading')) : null,
      h(StatusCard, { ...shared, credentials: data.credentials }),
      h(CredentialRequestsCard, { ...shared }),
      h(WhitelistCard, { ...shared, sessions: data.sessions }),
      h(MossCredentialCard, { ...shared, credentials: data.credentials }),
      h(UserCredentialsCard, { ...shared, credentials: data.credentials }),
      h(TokensCard, { ...shared, tokens: data.tokens }),
      h(GatewayCard, { ...shared, settings: data.settings, tokens: data.tokens }),
      h(DirectToolsCard, { ...shared, settings: data.settings }),
      h(ProfileCard, { ...shared, settings: data.settings }),
      h(SummarizerCard, { ...shared, settings: data.settings }),
      h(SessionPermissionCard, { ...shared, settings: data.settings }),
      h(LlmReviewCard, { ...shared, settings: data.settings }),
    );
  }
  return SettingsSection;
}
