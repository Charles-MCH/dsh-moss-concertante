/**
 * Pending-interaction cards: the original question / approval object as the
 * Host exposes it, answered from the PC through `interaction.answer`.
 *
 * The voice foreground can relay ordinary questions, but approvals are always
 * decided here (or on a paired phone) by an explicit click.
 */
import {
  approvalFacts,
  buildAnswers,
  clipText,
  createCustomAnswerHandler,
  emptyDraft,
  oneLine,
  toggleOption,
  type AnswerDraft,
} from './pure';
import { h, React, type ReactElement } from './react';
import type { VoiceStore } from './store';
import type { VoiceApi } from './api';
import type { AnswerPayload, ApprovalOutcome, AskQuestion, PendingInteraction } from './types';
import type { Translate } from './i18n';
import { Banner, Button, Empty, SectionTitle, Tag, type Message } from './ui';

export interface InteractionCardProps {
  entry: PendingInteraction;
  api: VoiceApi;
  store: VoiceStore;
  t: Translate;
}

const REASON_KEYS: Readonly<Record<string, string>> = {
  'not-pending': 'interaction.reason.not-pending',
  'invalid-outcome': 'interaction.reason.invalid-outcome',
  disposed: 'interaction.reason.disposed',
  'invalid-request-id': 'interaction.reason.invalid-request-id',
};

function reasonText(t: Translate, reason: string | undefined): string {
  if (reason === undefined || reason.length === 0) return t('common.unknown');
  const key = REASON_KEYS[reason];
  return key === undefined ? t('interaction.reason.generic', { reason }) : t(key as Parameters<Translate>[0]);
}

function questionLabel(question: AskQuestion): string {
  return clipText(question.header ?? question.question, 40);
}

function QuestionCard({ entry, api, store, t }: InteractionCardProps): ReactElement {
  const [draft, setDraft] = React.useState<AnswerDraft>(emptyDraft);
  const [submitting, setSubmitting] = React.useState(false);
  const [message, setMessage] = React.useState<Message | null>(null);

  const submit = async (): Promise<void> => {
    const built = buildAnswers(entry.questions, draft);
    if (!built.ok) {
      const question = entry.questions.find((candidate) => candidate.id === built.questionId);
      setMessage({
        tone: 'danger',
        text: t(`interaction.question.error.${built.code}` as Parameters<Translate>[0], {
          question: question === undefined ? built.questionId : questionLabel(question),
        }),
      });
      return;
    }
    setSubmitting(true);
    const payload: AnswerPayload = { requestId: entry.requestId, kind: 'question', answers: built.answers };
    const result = await store.run(`interaction.answer:${entry.requestId}`, () => api.answerInteraction(payload));
    setSubmitting(false);
    if (!result.ok) {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
      return;
    }
    setMessage(
      result.value.accepted
        ? { tone: 'success', text: t('interaction.accepted') }
        : { tone: 'danger', text: t('interaction.rejected', { reason: reasonText(t, result.value.reason) }) },
    );
  };

  return h(
    'div',
    { className: 'mlg-card', 'data-kind': 'question' },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h('span', { className: 'mlg-card-title' }, t('interaction.question.title')),
      h(
        'span',
        { className: 'mlg-row' },
        entry.forwardedToMoss ? h(Tag, { tone: 'info' }, t('interaction.forwarded')) : h(Tag, {}, t('interaction.localOnly')),
      ),
    ),
    entry.questions.length === 0 ? h(Empty, {}, t('common.unknown')) : null,
    ...entry.questions.map((question) => {
      const options = Array.isArray(question.options) ? question.options : [];
      const selected = draft.selected[question.id] ?? [];
      const multi = question.multiSelect === true;
      return h(
        'div',
        { key: question.id, className: 'mlg-field' },
        h(
          'div',
          { className: 'mlg-between mlg-wrap' },
          h('span', { className: 'mlg-field-label' }, question.header ?? question.question),
          options.length > 0 ? h(Tag, {}, multi ? t('interaction.question.multi') : t('interaction.question.single')) : null,
        ),
        question.header === undefined ? null : h('div', null, question.question),
        question.detail === undefined ? null : h('div', { className: 'mlg-field-hint' }, question.detail),
        ...options.map((option) =>
          h(
            'label',
            { key: option.label, className: 'mlg-option' },
            h('input', {
              type: multi ? 'checkbox' : 'radio',
              name: `${entry.requestId}:${question.id}`,
              checked: selected.includes(option.label),
              onChange: () => setDraft((current) => toggleOption(current, question, option.label)),
            }),
            h(
              'span',
              { className: 'mlg-option-text' },
              h('span', null, option.label),
              option.description === undefined ? null : h('span', { className: 'mlg-option-desc' }, option.description),
            ),
          ),
        ),
        h('textarea', {
          className: 'mlg-textarea',
          value: draft.custom[question.id] ?? '',
          placeholder: options.length === 0 ? t('interaction.question.customFree') : t('interaction.question.custom'),
          'aria-label': options.length === 0 ? t('interaction.question.customFree') : t('interaction.question.custom'),
          // High: read event.currentTarget.value synchronously; React nulls
          // currentTarget after dispatch while the updater runs later.
          onChange: createCustomAnswerHandler(question.id, setDraft),
        }),
      );
    }),
    message === null ? null : h(Banner, { tone: message.tone }, message.text),
    h(
      'div',
      { className: 'mlg-between' },
      h('span', { className: 'mlg-small mlg-muted mlg-mono' }, entry.requestId),
      h(
        Button,
        { variant: 'primary', size: 'sm', busy: submitting, disabled: entry.questions.length === 0, onClick: () => void submit() },
        submitting ? t('interaction.question.submitting') : t('interaction.question.submit'),
      ),
    ),
  );
}

function ApprovalCard({ entry, api, store, t }: InteractionCardProps): ReactElement {
  const [pending, setPending] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<Message | null>(null);
  const facts = React.useMemo(() => approvalFacts(entry), [entry]);
  const intent = entry.intent;
  const canRemember = intent !== undefined && intent !== null && intent.remember !== undefined && intent.remember !== null;
  const intentText = intent !== undefined && intent !== null
    ? (typeof intent.display === 'string' && intent.display.length > 0
      ? intent.display
      : (typeof intent.subject === 'string' && intent.subject.length > 0 ? intent.subject : null))
    : null;

  const decide = async (outcome: ApprovalOutcome, remember = false): Promise<void> => {
    const key = remember ? `${outcome}:remember` : outcome;
    setPending(key);
    // Intent approvals accept only the fixed approval semantics
    // (`outcome` + optional `remember: true`); the Host maps them onto the
    // original intent labels and validates them authoritatively.
    const payload: AnswerPayload = {
      requestId: entry.requestId,
      kind: 'approval',
      outcome,
      ...(remember ? { remember: true } : {}),
    };
    const result = await store.run(`interaction.answer:${entry.requestId}`, () => api.answerInteraction(payload));
    setPending(null);
    if (!result.ok) {
      setMessage({ tone: 'danger', text: t('common.error', { message: result.message }) });
      return;
    }
    setMessage(
      result.value.accepted
        ? { tone: 'success', text: t('interaction.accepted') }
        : { tone: 'danger', text: t('interaction.rejected', { reason: reasonText(t, result.value.reason) }) },
    );
  };

  const row = (label: string, value: string | null): ReactElement | null =>
    value === null
      ? null
      : h(
        'div',
        { key: label, className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, label),
        h('span', { className: 'mlg-status-value mlg-mono' }, value),
      );

  return h(
    'div',
    { className: 'mlg-card', 'data-kind': 'approval' },
    h(
      'div',
      { className: 'mlg-between mlg-wrap' },
      h('span', { className: 'mlg-card-title' }, t('interaction.approval.title')),
      h(Tag, { tone: 'warn' }, t('interaction.approval.tool')),
    ),
    h(
      'div',
      { className: 'mlg-status' },
      h(
        'div',
        { className: 'mlg-status-line' },
        h('span', { className: 'mlg-status-key' }, t('interaction.approval.tool')),
        h('span', { className: 'mlg-status-value mlg-mono' }, facts.toolName ?? t('interaction.approval.unknownTool')),
      ),
      row(t('interaction.approval.callId'), facts.callId),
      row(t('interaction.approval.reason'), facts.reason),
      row(t('interaction.approval.displayReason'), facts.displayReason),
      row(t('interaction.approval.intent'), intentText === null ? null : clipText(intentText, 400)),
    ),
    facts.toolArguments === null
      ? h('div', { className: 'mlg-small mlg-secondary' }, t('interaction.approval.argumentsElsewhere'))
      : h(
        'div',
        { className: 'mlg-field' },
        h('span', { className: 'mlg-status-key' }, t('interaction.approval.arguments')),
        h('div', { className: 'mlg-status-value mlg-mono mlg-truncate' }, oneLine(facts.toolArguments, 160)),
        h(
          'details',
          { className: 'mlg-details' },
          h('summary', null, t('interaction.approval.argumentsFull')),
          h('pre', { className: 'mlg-pre' }, facts.toolArguments),
        ),
      ),
    h(
      'details',
      { className: 'mlg-details' },
      h('summary', null, t('interaction.approval.raw')),
      h('pre', { className: 'mlg-pre' }, facts.raw),
    ),
    h('div', { className: 'mlg-small mlg-secondary' }, t('interaction.approval.hint')),
    message === null ? null : h(Banner, { tone: message.tone }, message.text),
    h(
      'div',
      { className: 'mlg-row' },
      h(
        Button,
        { variant: 'accent', size: 'sm', busy: pending === 'allowed-once', disabled: pending !== null, onClick: () => void decide('allowed-once') },
        pending === 'allowed-once' ? t('interaction.approval.submitting') : t('interaction.approval.allow'),
      ),
      h(
        Button,
        { variant: 'danger', size: 'sm', busy: pending === 'rejected', disabled: pending !== null, onClick: () => void decide('rejected') },
        pending === 'rejected' ? t('interaction.approval.submitting') : t('interaction.approval.reject'),
      ),
      canRemember
        ? h(
          Button,
          {
            variant: 'accent',
            size: 'sm',
            busy: pending === 'allowed-once:remember',
            disabled: pending !== null,
            onClick: () => void decide('allowed-once', true),
          },
          pending === 'allowed-once:remember' ? t('interaction.approval.submitting') : t('interaction.approval.allowRemember'),
        )
        : null,
      canRemember
        ? h(
          Button,
          {
            variant: 'danger',
            size: 'sm',
            busy: pending === 'rejected:remember',
            disabled: pending !== null,
            onClick: () => void decide('rejected', true),
          },
          pending === 'rejected:remember' ? t('interaction.approval.submitting') : t('interaction.approval.rejectRemember'),
        )
        : null,
    ),
  );
}

export function InteractionCard(props: InteractionCardProps): ReactElement {
  return props.entry.kind === 'approval' ? h(ApprovalCard, props) : h(QuestionCard, props);
}

/** The pending list with its heading; nothing renders when there is none. */
export function InteractionList(props: InteractionCardProps & { entries: readonly PendingInteraction[] }): ReactElement | null {
  if (props.entries.length === 0) return null;
  return h(
    'section',
    { className: 'mlg-status' },
    h(
      'div',
      { className: 'mlg-between' },
      h(SectionTitle, {}, props.t('interaction.title')),
      h(Tag, { tone: 'warn' }, props.t('interaction.count', { count: props.entries.length })),
    ),
    ...props.entries.map((entry) =>
      h(InteractionCard, { key: entry.requestId, entry, api: props.api, store: props.store, t: props.t }),
    ),
  );
}
