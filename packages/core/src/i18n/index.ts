import pl from './pl.json';
import ru from './ru.json';
import uk from './uk.json';

const catalogs = { en: {}, pl, ru, uk };
type Language = keyof typeof catalogs;
let override: string | undefined;

/** Set only in a client that owns its own UI, never per session in the shared daemon. */
export function setUiLanguage(language: string): void {
  override = language || undefined;
}

export function uiLanguage(): Language {
  const env = typeof process === 'undefined' ? undefined : process.env;
  const browser = 'window' in globalThis && 'navigator' in globalThis ? globalThis.navigator.language : undefined;
  const locale = override || env?.ORDEWELL_LANG || browser || env?.LC_ALL || env?.LC_MESSAGES || env?.LANG || 'en';
  const base = locale.toLowerCase().split(/[-_.@]/, 1)[0];
  return base === 'ru' || base === 'uk' || base === 'pl' ? base : 'en';
}

/**
 * Only pass application copy here. Dynamic values (including agent output) stay literal.
 * `context` tells apart one English word with two meanings, such as Run the
 * section and Run the button: the catalog keys it as `context|English`.
 */
export function uiText(english: string, values?: Readonly<Record<string, string | number>>, context?: string): string {
  const catalog: Readonly<Record<string, string>> = catalogs[uiLanguage()];
  const key = context ? `${context}|${english}` : english;
  const text = Object.hasOwn(catalog, key) ? catalog[key] : Object.hasOwn(catalog, english) ? catalog[english] : english;
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (match, key: string) => Object.hasOwn(values, key) ? String(values[key]) : match);
}

export function uiCount(count: number, singular: string, plural: string): string {
  const category = new Intl.PluralRules(uiLanguage()).select(count);
  if (category === 'few') {
    const few = uiText('few ' + plural);
    if (few !== 'few ' + plural) return count + ' ' + few;
  }
  return count + ' ' + uiText(category === 'one' ? singular : plural);
}
