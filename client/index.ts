/**
 * Client entry for dsh-moss-concertante.
 *
 * The browser artifact is generated from this module by `client/bundle.mjs`:
 * it wraps the compiled CommonJS modules in one classic script that calls
 * `window.__ModuleLoader__.load({ id, factory(require) { ... } })` and returns
 * this module's exports as the Cordis plugin.
 */
import { createApi } from './api';
import { icon } from './icons';
import { createTranslator, DICTIONARIES, NAMESPACE } from './i18n';
import { createOverlayRoot } from './overlay';
import { h, type ReactNode } from './react';
import { createSettingsSection } from './settings';
import { createVoiceStore } from './store';
import type { ClientCtx } from './types';

/** Services this plugin needs before `apply` runs. */
export const inject: string[] = ['slots', 'connection', 'locale'];

const SECTION_ID = 'moss-concertante';
const OVERLAY_ID = 'moss-concertante.overlay';

function SectionIcon(props: { size?: number; active?: boolean }): ReactNode {
  return h(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        color: props.active === true ? 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6)' : 'currentColor',
      },
    },
    icon('wave', props.size ?? 16),
  );
}

function report(what: string, error: unknown): void {
  try {
    console.error(`[dsh-moss-concertante] ${what} failed:`, error);
  } catch {
    /* logging must never break the client */
  }
}

export function apply(ctx: ClientCtx): void {
  const disposers: Array<() => void> = [];

  let bound: ((key: string, params?: Record<string, unknown>) => string) | undefined;
  try {
    disposers.push(ctx.locale.register(NAMESPACE, 'zh', DICTIONARIES.zh));
    disposers.push(ctx.locale.register(NAMESPACE, 'en', DICTIONARIES.en));
    bound = ctx.locale.bind(NAMESPACE);
  } catch (error) {
    report('locale registration', error);
  }
  const t = createTranslator(bound);

  const api = createApi(ctx.connection.rpc);
  const store = createVoiceStore(api);
  disposers.push(() => store.dispose());

  try {
    const overlayRoot = createOverlayRoot({ api, store, t });
    // P3-5 fallback: the plugin effect disposer also disposes the overlay's
    // desktop-audio client (its component unmount effect does the same).
    disposers.push(() => overlayRoot.dispose());
    disposers.push(
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: OVERLAY_ID, locale: NAMESPACE, inject: () => ({}) },
          overlayRoot,
        ),
      ),
    );
  } catch (error) {
    report('shell.overlay registration', error);
  }

  try {
    const settingsSection = createSettingsSection({ api, store, t });
    disposers.push(
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: SECTION_ID, order: 60, label: () => t('nav'), locale: NAMESPACE, inject: () => ({}) },
          settingsSection,
        ),
      ),
    );
    disposers.push(
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          { name: 'settings.section.icon', id: SECTION_ID, label: SECTION_ID, inject: () => ({}) },
          SectionIcon,
        ),
      ),
    );
  } catch (error) {
    report('settings.section registration', error);
  }

  const dispose = (): void => {
    for (const disposer of disposers.splice(0).reverse()) {
      try {
        disposer();
      } catch (error) {
        report('dispose', error);
      }
    }
  };

  if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dsh-moss-concertante: client registrations');
}
