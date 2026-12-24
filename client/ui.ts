/**
 * Small presentational building blocks shared by the overlay and settings.
 */
import { icon } from './icons';
import { h, portal, React, type ReactElement, type ReactNode } from './react';
import { STYLES } from './styles';
import type { Tone } from './pure';
import type { VoiceStore } from './store';

/** Style element rendered next to the component that needs it (unmounting removes it). */
export function styleTag(): ReactElement {
  return h('style', null, STYLES);
}

export interface Message {
  tone: Tone;
  text: string;
}

export function Banner({ tone, children }: { tone: Tone; children: ReactNode }): ReactElement {
  return h('div', { className: 'mlg-banner', 'data-tone': tone, role: tone === 'danger' ? 'alert' : 'status' }, children);
}

export function Tag({ tone, children }: { tone?: Tone; children: ReactNode }): ReactElement {
  return h('span', { className: 'mlg-tag', ...(tone === undefined ? {} : { 'data-tone': tone }) }, children);
}

export type ButtonVariant = 'default' | 'primary' | 'accent' | 'danger' | 'ghost';

export interface ButtonProps {
  children: ReactNode;
  onClick?: () => void;
  variant?: ButtonVariant;
  size?: 'md' | 'sm';
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  icon?: ReactNode;
  ariaLabel?: string;
  className?: string;
  type?: 'button' | 'submit';
}

const BUTTON_VARIANTS: Readonly<Record<ButtonVariant, string>> = {
  default: '',
  primary: ' mlg-btn-primary',
  accent: ' mlg-btn-accent',
  danger: ' mlg-btn-danger',
  ghost: ' mlg-btn-ghost',
};

export function Button(props: ButtonProps): ReactElement {
  const variant = BUTTON_VARIANTS[props.variant ?? 'default'];
  const size = props.size === 'sm' ? ' mlg-btn-sm' : '';
  const className = `mlg-btn${variant}${size}${props.className === undefined ? '' : ` ${props.className}`}`;
  return h(
    'button',
    {
      type: props.type ?? 'button',
      className,
      disabled: props.disabled === true || props.busy === true,
      onClick: props.onClick,
      ...(props.title === undefined ? {} : { title: props.title }),
      ...(props.ariaLabel === undefined ? {} : { 'aria-label': props.ariaLabel }),
      ...(props.busy === true ? { 'aria-busy': 'true' } : {}),
    },
    props.busy === true ? icon('spinner', 14, 'mlg-spin') : props.icon,
    props.children,
  );
}

/** A button whose destructive action needs a second click. */
export function ConfirmButton(props: ButtonProps & { confirmLabel: string; onConfirm: () => void }): ReactElement {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return h(Button, {
    ...props,
    variant: props.variant ?? 'danger',
    size: props.size ?? 'sm',
    onClick: () => {
      if (armed) {
        setArmed(false);
        props.onConfirm();
        return;
      }
      setArmed(true);
    },
    children: armed ? props.confirmLabel : props.children,
  });
}

export interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}

export function Switch(props: SwitchProps): ReactElement {
  return h(
    'button',
    {
      type: 'button',
      role: 'switch',
      className: 'mlg-switch',
      'aria-checked': props.checked,
      'aria-label': props.label,
      ...(props.id === undefined ? {} : { id: props.id }),
      disabled: props.disabled === true,
      onClick: () => props.onChange(!props.checked),
    },
    h('span', { className: 'mlg-switch-thumb' }),
  );
}

export interface FieldProps {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: ReactNode;
  counter?: ReactNode;
  children: ReactNode;
}

export function Field(props: FieldProps): ReactElement {
  return h(
    'div',
    { className: 'mlg-field' },
    h(
      'div',
      { className: 'mlg-between' },
      h('label', { className: 'mlg-field-label', ...(props.htmlFor === undefined ? {} : { htmlFor: props.htmlFor }) }, props.label),
      props.counter,
    ),
    props.children,
    props.hint === undefined ? null : h('div', { className: 'mlg-field-hint' }, props.hint),
    props.error === undefined ? null : h('div', { className: 'mlg-field-error' }, props.error),
  );
}

export function SectionTitle({ children }: { children: ReactNode }): ReactElement {
  return h('div', { className: 'mlg-section-title' }, children);
}

export function Empty({ children }: { children: ReactNode }): ReactElement {
  return h('div', { className: 'mlg-empty' }, children);
}

export interface ModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}

/** Centered dialog portalled into `document.body`. */
export function Modal(props: ModalProps): ReactNode {
  if (!props.open) return null;
  return portal(
    h(
      'div',
      {
        className: 'mlg-modal-mask',
        onClick: (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
          if (event.target === event.currentTarget) props.onClose();
        },
      },
      h(
        'div',
        { className: 'mlg-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
        h('h3', { className: 'mlg-modal-title' }, props.title),
        h('div', { className: 'mlg-modal-body' }, props.children),
        h('div', { className: 'mlg-modal-actions' }, props.actions),
      ),
    ),
  );
}

/** Subscribe a component to the shared voice store. */
export function useStore(store: VoiceStore): ReturnType<VoiceStore['getSnapshot']> {
  return React.useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** `matchMedia` as a boolean, safe in non-browser compositions. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = React.useState(() => (typeof matchMedia === 'function' ? matchMedia(query).matches : false));
  React.useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const list = matchMedia(query);
    const onChange = (): void => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Copy text with the async Clipboard API, falling back to `execCommand`. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  try {
    document.body.appendChild(area);
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
