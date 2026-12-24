/**
 * UI dictionaries.
 *
 * `locale/zh.json` and `locale/en.json` are the single source of truth: the
 * Host reads their `meta` block for the plugin page, and the bundler inlines
 * both files into the client artifact, where they are registered with the DSH
 * locale service under this plugin's namespace.
 */
import zhJson = require('../locale/zh.json');
import enJson = require('../locale/en.json');

/** Every UI text key (the Host-only `meta` block is not UI copy). */
export type DictKey = Exclude<keyof typeof zhJson, 'meta'>;

export type Dict = Record<DictKey, string>;

const zh = zhJson as unknown as Dict;
const en = enJson as unknown as Dict;

// Compile-time bilingual balance: English must carry every Chinese key.
const englishIsComplete: Record<DictKey, string> = enJson;
void englishIsComplete;

/** Locale namespace this plugin owns. */
export const NAMESPACE = 'moss-concertante';

export const DICTIONARIES: Readonly<Record<'zh' | 'en', Dict>> = { zh, en };

export type Translate = (key: DictKey, params?: Record<string, unknown>) => string;

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => (name in params ? String(params[name]) : match));
}

function localTranslate(key: DictKey, params?: Record<string, unknown>): string {
  let language: 'zh' | 'en' = 'en';
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.toLowerCase().startsWith('zh')) {
      language = 'zh';
    }
  } catch {
    /* a non-browser composition keeps English */
  }
  const dictionary = DICTIONARIES[language];
  return interpolate(dictionary[key] ?? en[key] ?? key, params);
}

/**
 * Build the translate function used by every component. When the DSH locale
 * service is available its bound translate wins (it follows the user's
 * language preference); otherwise the inlined dictionaries are used.
 */
export function createTranslator(bound?: (key: string, params?: Record<string, unknown>) => string): Translate {
  if (typeof bound !== 'function') return localTranslate;
  return (key, params) => {
    const text = bound(key, params);
    // A missing key resolves to the key itself in the locale service; fall
    // back to the inlined dictionary so no raw key ever reaches the screen.
    return text === key ? localTranslate(key, params) : text;
  };
}
