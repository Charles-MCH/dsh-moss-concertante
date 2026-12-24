/**
 * `shell.overlay` entry: the single global voice button and its expanded
 * panel. The overlay layer itself is click-through, so the root only takes
 * pointer events on the pill and the panel.
 */
import { icon } from './icons';
import { InteractionList } from './interaction';
import { CredentialReminderList } from './credential-reminder';
import type { DictKey, Translate } from './i18n';
import { CAPTURE_EFFECT_CONSTRAINTS, createDesktopAudio, uplinkSourceRole, type CaptureConstraintReport } from './audio';
import {
  captionFollowKey,
  callStateMeta,
  clipText,
  formatClock,
  formatDuration,
  normalizeLastError,
  shortId,
  sortTasks,
  summarizeTasks,
  taskTone,
} from './pure';
import { useCollapsedPref } from './prefs';
import { h, React, type ReactElement, type ReactNode } from './react';
import type { VoiceStore } from './store';
import type { VoiceApi } from './api';
import type { ApiResult, SessionEntry, TaskView } from './types';
import { Banner, Button, Empty, SectionTitle, styleTag, Tag, useMediaQuery, useStore, type Message } from './ui';

export interface OverlayDeps {
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
}

/** The overlay component plus a plugin-lifetime disposer for its audio client (P3-5). */
export type OverlayRootComponent = (() => ReactNode) & { dispose(): void };

const MAX_TASKS = 8;

/** States in which mute / interrupt are meaningful. */
function controlsEnabled(state: string): boolean {
  return state === 'attached' || state === 'paused' || state === 'reconnecting';
}

/**
 * Explicit echo-cancellation verification warning. Browsers/devices may ignore
 * `echoCancellation` / `noiseSuppression` / `autoGainControl` silently, so the
 * raw values read back from `track.getSettings()` are surfaced here (and remain
 * available in `snapshot.captureConstraints` for diagnostics).
 */
function CaptureConstraintNotice({ report, t }: { report: CaptureConstraintReport; t: Translate }): ReactElement {
  const effects = CAPTURE_EFFECT_CONSTRAINTS.map((name) => {
    const status = report.status[name];
    const raw = report.actual[name];
    const rawText = raw === null ? '' : ` (${String(raw)})`;
    return `${t(`audio.constraints.effect.${name}` as DictKey)}: ${t(`audio.constraints.state.${status}` as DictKey)}${rawText}`;
  }).join(' · ');
  const sampleRate = report.actual.sampleRate === null ? '—' : String(report.actual.sampleRate);
  const channelCount = report.actual.channelCount === null ? '—' : String(report.actual.channelCount);
  return h(
    Banner,
    { tone: 'warn' },
    h('div', { className: 'mlg-constraints-title', 'data-constraints': JSON.stringify(report.actual) }, t('audio.constraints.title')),
    h('div', { className: 'mlg-small' }, effects),
    h('div', { className: 'mlg-small mlg-mono' }, t('audio.constraints.actualDetail', { sampleRate, channelCount })),
    report.retried ? h('div', { className: 'mlg-small' }, t('audio.constraints.retried')) : null,
    report.retryError === null
      ? null
      : h('div', { className: 'mlg-small' }, t('audio.constraints.retryFailed', { message: report.retryError })),
    h('div', { className: 'mlg-small' }, t('audio.constraints.hint')),
  );
}

function TaskRow({ task, t }: { task: TaskView; t: Translate }): ReactElement {
  const lastProgress = task.progress.length > 0 ? task.progress[task.progress.length - 1] : undefined;
  const statusKey = `task.status.${task.status}` as DictKey;
  return h(
    'div',
    { className: 'mlg-task' },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h(Tag, { tone: taskTone(task.status) }, t(statusKey)),
      h('span', { className: 'mlg-small mlg-muted' }, formatClock(task.updatedAt)),
    ),
    h('div', { className: 'mlg-task-objective' }, clipText(task.objective, 160)),
    h(
      'div',
      { className: 'mlg-small mlg-secondary mlg-truncate' },
      t('tasks.target', { title: task.target.title }),
    ),
    lastProgress === undefined ? null : h('div', { className: 'mlg-task-progress' }, clipText(lastProgress.text, 160)),
    task.result === undefined ? null : h('div', { className: 'mlg-small' }, `${t('tasks.result')}：${clipText(task.result, 200)}`),
    task.uncertainty === undefined
      ? null
      : h('div', { className: 'mlg-small mlg-warn-text' }, `${t('tasks.uncertainty')}：${clipText(task.uncertainty, 200)}`),
  );
}

export function createOverlayRoot({ api, store, t }: OverlayDeps): OverlayRootComponent {
  // One desktop-audio client for the lifetime of the overlay. It drives the
  // browser microphone/speaker path over the plugin gateway's loopback WS; the
  // overlay only mirrors its small observable snapshot.
  const audio = createDesktopAudio({ api });

  function OverlayRoot(): ReactNode {
    const snapshot = useStore(store);
    const audioSnapshot = React.useSyncExternalStore(audio.subscribe, audio.getSnapshot);
    const [open, setOpen] = React.useState(false);
    const { collapsed: tasksCollapsed, toggle: toggleTasksCollapsed } = useCollapsedPref('tasks');
    const [actionMessage, setActionMessage] = React.useState<Message | null>(null);
    const [sessions, setSessions] = React.useState<SessionEntry[] | null>(null);
    const [sessionsError, setSessionsError] = React.useState<string | null>(null);
    const [now, setNow] = React.useState(() => Date.now());
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const captionRef = React.useRef<HTMLDivElement | null>(null);
    const isMobile = useMediaQuery('(max-width: 640px)');

    const state = snapshot.state;
    const callState = state?.state ?? 'idle';
    const meta = callStateMeta(callState);
    const pending = state?.pendingInteractions ?? [];
    const credentialRequests = state?.pendingCredentialRequests ?? [];
    const alertCount = pending.length + credentialRequests.length;
    const busy = snapshot.busy !== null;
    const live = state !== null && meta.live;
    const transcript = state?.recentTranscript ?? [];
    // Two-layer mute: the microphone button/tag follows this connection's own
    // explicit switch only (`state.explicitMuted`); the Host global layer is a
    // separate visible hint and gate inside the audio client. NEVER derive the
    // local switch from the RPC state's legacy global `state.muted`.
    const muted = audioSnapshot.muted;
    const hostGlobalMuted = audioSnapshot.globalMuted === true;
    // Uplink source visibility: compare THIS audio connection's id with the
    // gateway-selected source id from the tailored `state` frame (no device
    // metadata crosses the wire). 'unknown' when no audio socket / no state
    // was received (or an older Host), 'pending' while a non-'none' mode has
    // no selected connection yet (waiting for the first frame).
    const uplinkRole = uplinkSourceRole(
      audioSnapshot.connectionId,
      audioSnapshot.selectedConnectionId,
      audioSnapshot.uplinkMode,
    );
    const mutedWhileOtherUplink = live && muted && uplinkRole === 'other';

    // Tick the duration only while a call is live.
    React.useEffect(() => {
      if (!live) return;
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(timer);
    }, [live]);

    // Desktop local audio: start capture/playback as soon as the call is live,
    // stop everything when it ends or the overlay unmounts.
    React.useEffect(() => {
      if (live) void audio.start({ port: state?.settings?.gateway?.port });
      else audio.stop();
    }, [live]);

    // P3-5: full dispose (not just stop) when the overlay unmounts; the plugin
    // effect disposer calls the same idempotent method as a fallback.
    React.useEffect(() => () => audio.dispose(), []);

    // Keep the live-caption scroller pinned to the newest line. The buffer is
    // capped at 50 entries, so depending on transcript.length would stop
    // firing once full; depend on the identity of the LAST caption instead
    // (P3-2).
    const lastCaptionKey = captionFollowKey(transcript);
    React.useEffect(() => {
      const node = captionRef.current;
      if (node !== null && node !== undefined) node.scrollTop = node.scrollHeight;
    }, [lastCaptionKey]);

    // The target picker needs the whitelisted sessions; load them on open.
    React.useEffect(() => {
      if (!open) return;
      let cancelled = false;
      void (async () => {
        const result = await api.listSessions();
        if (cancelled) return;
        if (result.ok) {
          setSessions(result.value.sessions);
          setSessionsError(null);
        } else {
          setSessionsError(result.message);
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [open]);

    // Escape and an outside press collapse the panel.
    React.useEffect(() => {
      if (!open) return;
      const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') setOpen(false);
      };
      const onPointerDown = (event: PointerEvent): void => {
        const root = rootRef.current;
        if (root !== null && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
      };
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('pointerdown', onPointerDown);
      return () => {
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('pointerdown', onPointerDown);
      };
    }, [open]);

    const act = async (key: string, operation: () => Promise<ApiResult<unknown>>): Promise<void> => {
      setActionMessage(null);
      const result = await store.run(key, operation);
      if (!result.ok) setActionMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
    };

    const tasks = sortTasks(state?.tasks ?? []);
    const taskSummary = summarizeTasks(tasks);
    const lastErrorDisplay = normalizeLastError(state?.lastError ?? null, t);
    const startedAt = state?.call.startedAt ?? null;
    const canStart = state === null ? false : !meta.live;
    const canStop = state !== null && meta.live;
    const canMute = state !== null && controlsEnabled(callState);

    const panel = open
      ? h(
        'section',
        { className: 'mlg-panel', role: 'dialog', 'aria-label': t('overlay.title') },
        h(
          'header',
          { className: 'mlg-panel-header' },
          h(
            'span',
            { className: 'mlg-panel-title' },
            icon(meta.icon, 16, meta.busy ? 'mlg-spin' : undefined),
            t('overlay.title'),
          ),
          h(
            Button,
            { variant: 'ghost', size: 'sm', ariaLabel: t('overlay.collapse'), title: t('overlay.collapse'), onClick: () => setOpen(false) },
            icon('close', 14),
          ),
        ),
        h(
          'div',
          { className: 'mlg-panel-body' },
          h(
            'div',
            { className: 'mlg-status' },
            h(
              'div',
              { className: 'mlg-status-line' },
              h(Tag, { tone: meta.tone }, t(meta.labelKey as DictKey)),
              muted ? h(Tag, { tone: 'warn' }, t('status.muted')) : null,
              hostGlobalMuted ? h(Tag, { tone: 'warn' }, t('status.hostGlobalMuted')) : null,
              audioSnapshot.phase === 'active'
                ? h(Tag, { tone: 'success' }, t('audio.status.active'))
                : audioSnapshot.phase === 'starting'
                  ? h(Tag, { tone: 'info' }, t('audio.status.starting'))
                  : audioSnapshot.phase === 'reconnecting'
                    ? h(Tag, { tone: 'warn' }, t('audio.status.reconnecting'))
                    : null,
              live && startedAt !== null ? h('span', { className: 'mlg-small mlg-muted' }, t('status.duration', { duration: formatDuration(now - startedAt) })) : null,
            ),
            // L1: the uplink-source row is meaningful only while a call is
            // live (the desktop audio socket only exists while live). When not
            // live / not connected, do not render it at all instead of showing
            // "Host 未上报（旧版 Host）" as if the Host were outdated.
            live
              ? h(
                'div',
                { className: 'mlg-status-line' },
                h('span', { className: 'mlg-status-key' }, t('status.uplink')),
                h(
                  'span',
                  { className: 'mlg-status-value mlg-uplink', 'data-uplink-role': uplinkRole },
                  t(`uplink.role.${uplinkRole}` as DictKey),
                ),
              )
              : null,
            h(
              'div',
              { className: 'mlg-status-line' },
              h('span', { className: 'mlg-status-key' }, t('status.target')),
              h('span', { className: 'mlg-status-value mlg-truncate' }, state?.target?.title ?? t('status.targetNone')),
            ),
            state == null || state.call.callId === null
              ? null
              : h('div', { className: 'mlg-small mlg-muted mlg-mono' }, `MOSS ${shortId(state.call.sessionId ?? state.call.callId)}`),
          ),
          lastErrorDisplay === null
            ? null
            : h(
              Banner,
              { tone: 'danger' },
              lastErrorDisplay.text,
              lastErrorDisplay.code === null
                ? null
                : h('span', { className: 'mlg-small mlg-muted mlg-mono', title: lastErrorDisplay.code }, ` (${lastErrorDisplay.code})`),
            ),
          state !== null && !state.toolRegistryAvailable
            ? h(
              Banner,
              { tone: 'warn' },
              t('status.toolRegistry'),
              state.toolRegistryError === null ? null : h('div', { className: 'mlg-small' }, t('status.toolRegistryDetail', { message: state.toolRegistryError })),
            )
            : null,
          snapshot.transportError === null ? null : h(Banner, { tone: 'warn' }, t('status.transportError', { message: snapshot.transportError })),
          // Always-present slot: a conditional sibling here would shift the
          // indices of every following sibling when the audio error appears or
          // clears, remounting the reminder/question cards and losing drafts.
            h(
              'div',
              { className: 'mlg-audio-slot' },
              mutedWhileOtherUplink
                ? h(
                  Banner,
                  { tone: 'warn' },
                  t('uplink.mutedOther'),
                  h('div', { className: 'mlg-small' }, t('uplink.mutedOtherHint')),
                )
                : null,
              hostGlobalMuted
                ? h(
                  Banner,
                  { tone: 'warn' },
                  t('audio.globalMute.title'),
                  h('div', { className: 'mlg-small' }, t('audio.globalMute.hint')),
                )
                : null,
              audioSnapshot.error === null
              ? null
              : h(
                Banner,
                { tone: 'danger' },
                t(`audio.error.${audioSnapshot.error.code}` as DictKey),
                audioSnapshot.error.detail === undefined
                  ? null
                  : h('div', { className: 'mlg-small' }, clipText(audioSnapshot.error.detail, 240)),
                h(
                  'div',
                  { className: 'mlg-row' },
                  h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'primary',
                      onClick: () => {
                        // P2-2: retry the local microphone/playback path.
                        void audio.start({ port: state?.settings?.gateway?.port });
                      },
                    },
                    t('audio.retry'),
                  ),
                ),
              ),
            audioSnapshot.captureConstraints !== null && !audioSnapshot.captureConstraints.allApplied
              ? h(CaptureConstraintNotice, { report: audioSnapshot.captureConstraints, t })
              : null,
          ),
          actionMessage === null ? null : h(Banner, { tone: actionMessage.tone }, actionMessage.text),
          h(
            'div',
            { className: 'mlg-controls' },
            h(
              Button,
              { variant: 'primary', disabled: !canStart || busy, onClick: () => void act('call.start', () => api.startCall()), icon: icon('mic', 14) },
              t('control.start'),
            ),
            h(
              Button,
              { variant: 'danger', disabled: !canStop || busy, onClick: () => void act('call.stop', () => api.stopCall()), icon: icon('offline', 14) },
              t('control.stop'),
            ),
            h(
              Button,
              {
                disabled: !canMute || busy,
                title: hostGlobalMuted ? t('control.muteHintGlobal') : t('control.muteHint'),
                // Explicit per-connection mute only: send the `mute` frame on
                // this client's own audio WS (never the global RPC call.mute).
                // It cannot lift the Host's global mute layer.
                onClick: () => audio.setMuted(!muted),
                icon: icon(muted ? 'micOff' : 'mic', 14),
              },
              muted ? t('control.unmute') : t('control.mute'),
            ),
            h(
              Button,
              {
                disabled: !canMute || busy,
                onClick: () => {
                  // Flush the local playback queue first so the gateway
                  // receives the real playedMs with the interrupt frame; the
                  // RPC call covers the case where the local audio socket is
                  // not connected (permission denied / server-only start).
                  audio.interrupt();
                  void act('call.interrupt', () => api.interrupt());
                },
                icon: icon('pause', 14),
              },
              t('control.interrupt'),
            ),
          ),
          h('div', { className: 'mlg-small mlg-muted' }, t('audio.muteScopeHint')),
          h(
            'div',
            { className: 'mlg-field' },
            h('label', { className: 'mlg-field-label', htmlFor: 'mlg-target-select' }, t('target.select')),
            h(
              'select',
              {
                id: 'mlg-target-select',
                className: 'mlg-select',
                value: state?.targetSessionId ?? '',
                disabled: busy || (sessions !== null && sessions.length === 0),
                onChange: (event: { currentTarget: HTMLSelectElement }) => {
                  const value = event.currentTarget.value;
                  void act('sessions.select', () => api.selectSession(value.length === 0 ? null : value));
                },
              },
              h('option', { value: '' }, t('target.unselected')),
              ...(sessions ?? []).map((session) => h('option', { key: session.sessionId, value: session.sessionId }, session.title)),
            ),
            h(
              'div',
              { className: 'mlg-field-hint' },
              sessionsError !== null
                ? t('common.error', { message: sessionsError })
                : sessions !== null && sessions.length === 0
                  ? t('target.none')
                  : t('target.hint'),
            ),
          ),
          h(InteractionList, { entries: pending, api, store, t }),
          h(CredentialReminderList, { entries: credentialRequests, api, store, t }),
          h(
            'section',
            { className: 'mlg-status' },
            h(
              'button',
              {
                type: 'button',
                id: 'mlg-tasks-toggle',
                className: 'mlg-collapse-toggle',
                'aria-expanded': !tasksCollapsed,
                'aria-controls': 'mlg-task-list',
                title: t(tasksCollapsed ? 'tasks.expand' : 'tasks.collapse'),
                onClick: toggleTasksCollapsed,
              },
              h('span', null, t('tasks.summary', { total: taskSummary.total, active: taskSummary.active })),
              h('span', { className: 'mlg-collapse-arrow', 'aria-hidden': 'true' }, tasksCollapsed ? '▸' : '▾'),
            ),
            tasksCollapsed
              ? null
              : tasks.length === 0
                ? h(Empty, {}, t('tasks.empty'))
                : h(
                  'div',
                  { id: 'mlg-task-list', className: 'mlg-status mlg-scroll mlg-scroll-tasks' },
                  ...tasks.slice(0, MAX_TASKS).map((task) => h(TaskRow, { key: task.taskId, task, t })),
                  tasks.length > MAX_TASKS ? h('div', { className: 'mlg-small mlg-muted' }, t('tasks.more', { count: MAX_TASKS })) : null,
                ),
          ),
          h(
            'section',
            { className: 'mlg-status' },
            h(SectionTitle, {}, t('captions.title')),
            transcript.length === 0
              ? h('div', { className: 'mlg-small mlg-muted' }, t('captions.placeholder'))
              : h(
                'div',
                {
                  className: 'mlg-captions',
                  ref: captionRef,
                  role: 'log',
                  'aria-live': 'polite',
                  'aria-label': t('captions.title'),
                },
                ...transcript.map((entry, index) =>
                  h(
                    'div',
                    {
                      key: `${entry.at}-${index}`,
                      className: 'mlg-caption',
                      'data-role': entry.role === 'assistant' ? 'assistant' : 'user',
                    },
                    h(
                      'div',
                      { className: 'mlg-caption-meta' },
                      h('span', { className: 'mlg-caption-role' }, entry.role === 'assistant' ? t('captions.role.assistant') : t('captions.role.user')),
                      h('span', { className: 'mlg-caption-time' }, formatClock(entry.at)),
                    ),
                    h('div', { className: 'mlg-caption-text' }, entry.text),
                  ),
                ),
              ),
          ),
        ),
      )
      : null;

    return h(
      'div',
      { className: `mlg-root${isMobile ? ' mlg-root-mobile' : ''}`, ref: rootRef },
      styleTag(),
      panel,
      h(
        'button',
        {
          type: 'button',
          className: 'mlg-pill',
          'data-tone': meta.tone,
          'data-live': String(meta.live),
          'aria-expanded': open,
          'aria-label': t('overlay.open'),
          title: t('overlay.open'),
          onClick: () => setOpen((value) => !value),
        },
        h('span', { className: 'mlg-pill-icon' }, icon(meta.icon, 16, meta.busy ? 'mlg-spin' : meta.icon === 'wave' ? 'mlg-pulse' : undefined)),
        h('span', { className: 'mlg-pill-label' }, t(meta.labelKey as DictKey)),
        hostGlobalMuted && live
          ? h(
            'span',
            { className: 'mlg-pill-flag', title: t('audio.globalMute.title') },
            icon('micOff', 12),
            t('status.hostGlobalMutedShort'),
          )
          : null,
        live && uplinkRole === 'local'
          ? h(
            'span',
            { className: 'mlg-pill-flag', 'data-uplink': 'local', title: t('uplink.role.local') },
            icon('mic', 12),
            t('uplink.pill.local'),
          )
          : null,
        live && uplinkRole === 'other'
          ? h(
            'span',
            {
              className: 'mlg-pill-flag',
              'data-uplink': 'other',
              title: mutedWhileOtherUplink ? t('uplink.mutedOther') : t('uplink.role.other'),
            },
            icon('micOff', 12),
            t(mutedWhileOtherUplink ? 'uplink.pill.mutedOther' : 'uplink.pill.other'),
          )
          : null,
        alertCount > 0 ? h('span', { className: 'mlg-badge' }, String(alertCount)) : null,
      ),
    );
  }

  const root = OverlayRoot as OverlayRootComponent;
  root.dispose = () => {
    audio.dispose();
  };
  return root;
}
