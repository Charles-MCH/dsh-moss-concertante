/**
 * "Please enter credential <ref>" reminder cards (A1 desktop surface).
 *
 * The backend model can call `voice_request_credential` when a task needs a
 * saved user credential. The Host stores one reminder per ref and exposes it
 * as `state.pendingCredentialRequests`; this component renders that reminder
 * with the scrubbed reason and an inline password form. The plaintext value is
 * written only to the DSH credential store via `credentials.set`; it is never
 * echoed, logged, or shown again. Saving (or dismissing) clears the reminder
 * on the Host, so the list disappears on the next state refresh.
 */
import { icon } from './icons';
import type { Translate } from './i18n';
import { clipText } from './pure';
import { h, React, type ReactElement } from './react';
import type { VoiceApi } from './api';
import type { VoiceStore } from './store';
import type { CredentialRequestNotice } from './types';
import { Banner, Button, SectionTitle, Tag, type Message } from './ui';

export interface CredentialReminderProps {
  entry: CredentialRequestNotice;
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
  /** Called after a successful save/dismiss (the settings page reloads its credential list). */
  onChanged?: () => void;
}

export function CredentialReminderCard({ entry, api, store, t, onChanged }: CredentialReminderProps): ReactElement {
  const [open, setOpen] = React.useState(false);
  const [value, setValue] = React.useState('');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);

  const save = async (): Promise<void> => {
    if (value.length === 0) {
      setMessage({ tone: 'danger', text: t('credentialReminder.valueRequired') });
      return;
    }
    setBusy('save');
    setMessage(null);
    const result = await store.run(`credentials.set:${entry.ref}`, () => api.setCredential(entry.ref, value));
    setBusy(null);
    if (!result.ok) {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
      return;
    }
    setValue('');
    setOpen(false);
    setMessage({ tone: 'success', text: t('credentialReminder.saved', { ref: entry.ref }) });
    onChanged?.();
  };

  const dismiss = async (): Promise<void> => {
    setBusy('dismiss');
    setMessage(null);
    const result = await store.run(`credentials.dismissRequest:${entry.ref}`, () => api.dismissCredentialRequest(entry.ref));
    setBusy(null);
    if (!result.ok) {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
      return;
    }
    setOpen(false);
    setValue('');
    onChanged?.();
  };

  const inputId = `mlg-cred-${entry.requestId}`;
  return h(
    'div',
    { className: 'mlg-card', 'data-kind': 'credential-request' },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h('span', { className: 'mlg-card-title' }, t('credentialReminder.title')),
      h(Tag, { tone: 'warn' }, t('credentialReminder.badge')),
    ),
    h(
      'div',
      { className: 'mlg-status' },
      h(
        'div',
        { className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, t('credentialReminder.ref')),
        h('span', { className: 'mlg-status-value mlg-mono' }, entry.ref),
      ),
      entry.reason.length === 0
        ? null
        : h(
          'div',
          { className: 'mlg-status-line' },
          h('span', { className: 'mlg-status-key' }, t('credentialReminder.reasonLabel')),
          h('span', { className: 'mlg-status-value' }, clipText(entry.reason, 500)),
        ),
      entry.caller.sessionId === undefined
        ? null
        : h('div', { className: 'mlg-small mlg-muted mlg-mono' }, t('credentialReminder.caller', { sessionId: clipText(entry.caller.sessionId, 24) })),
    ),
    open
      ? h(
        'div',
        { className: 'mlg-field' },
        h('label', { className: 'mlg-field-label', htmlFor: inputId }, t('credentialReminder.valueLabel', { ref: entry.ref })),
        h('input', {
          id: inputId,
          className: 'mlg-input',
          type: 'password',
          autoComplete: 'new-password',
          spellCheck: false,
          value,
          placeholder: t('credentialReminder.valuePlaceholder'),
          onChange: (event: { currentTarget: HTMLInputElement }) => setValue(event.currentTarget.value),
        }),
        h('div', { className: 'mlg-field-hint' }, t('credentialReminder.valueHint')),
      )
      : null,
    message === null ? null : h(Banner, { tone: message.tone }, message.text),
    h(
      'div',
      { className: 'mlg-row' },
      open
        ? h(
          Button,
          { variant: 'primary', size: 'sm', busy: busy === 'save', disabled: busy !== null, icon: icon('key', 14), onClick: () => void save() },
          t('credentialReminder.save'),
        )
        : h(
          Button,
          { variant: 'primary', size: 'sm', disabled: busy !== null, icon: icon('key', 14), onClick: () => setOpen(true) },
          t('credentialReminder.enter'),
        ),
      open
        ? h(
          Button,
          {
            size: 'sm',
            variant: 'ghost',
            disabled: busy !== null,
            onClick: () => {
              setOpen(false);
              setValue('');
              setMessage(null);
            },
          },
          t('common.cancel'),
        )
        : null,
      h(
        Button,
        { size: 'sm', variant: 'ghost', busy: busy === 'dismiss', disabled: busy !== null, onClick: () => void dismiss() },
        t('credentialReminder.dismiss'),
      ),
    ),
  );
}

export interface CredentialReminderListProps {
  entries: readonly CredentialRequestNotice[];
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
  onChanged?: () => void;
}

/** Section wrapper with a heading and count; renders nothing when there is no reminder. */
export function CredentialReminderList({ entries, api, store, t, onChanged }: CredentialReminderListProps): ReactElement | null {
  if (entries.length === 0) return null;
  return h(
    'section',
    { className: 'mlg-status', 'data-section': 'credential-reminders' },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h(SectionTitle, {}, t('credentialReminder.sectionTitle')),
      h(Tag, { tone: 'warn' }, t('credentialReminder.count', { count: entries.length })),
    ),
    ...entries.map((entry) =>
      h(CredentialReminderCard, { key: entry.requestId, entry, api, store, t, ...(onChanged === undefined ? {} : { onChanged }) }),
    ),
  );
}
