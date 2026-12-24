/**
 * Browser-persisted UI preferences (collapsed state of the long lists).
 *
 * Storage is best-effort: private browsing, disabled storage or a non-browser
 * composition must never break the settings page or the overlay, so every
 * access is guarded and falls back to the first-visit default (collapsed).
 * Only the UI preference lives here; no Host data or configuration is stored.
 */
import { COLLAPSED_STORAGE_KEYS, normalizeCollapsed, type CollapsibleList } from './pure';
import { React } from './react';

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function readCollapsed(list: CollapsibleList): boolean {
  const store = storage();
  if (store === null) return true;
  try {
    return normalizeCollapsed(store.getItem(COLLAPSED_STORAGE_KEYS[list]), true);
  } catch {
    return true;
  }
}

export function writeCollapsed(list: CollapsibleList, collapsed: boolean): void {
  const store = storage();
  if (store === null) return;
  try {
    store.setItem(COLLAPSED_STORAGE_KEYS[list], collapsed ? 'true' : 'false');
  } catch {
    /* quota / disabled storage: keep the in-memory state only */
  }
}

export interface CollapsedControl {
  collapsed: boolean;
  toggle: () => void;
}

/** `collapsed` state initialized from localStorage; toggling persists it. */
export function useCollapsedPref(list: CollapsibleList): CollapsedControl {
  const [collapsed, setCollapsed] = React.useState<boolean>(() => readCollapsed(list));
  const toggle = React.useCallback(() => {
    setCollapsed((current) => {
      const next = !current;
      writeCollapsed(list, next);
      return next;
    });
  }, [list]);
  return { collapsed, toggle };
}
