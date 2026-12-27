import { uiText } from '@ordewell/core/plan-utils';
import type { Prefs } from '../../shared/bridge';

export type ThemePref = Prefs['theme'];

export const THEME_CHOICES: ReadonlyArray<{ value: ThemePref; label: string }> = [
  { value: 'dark', label: uiText('Dark') },
  { value: 'light', label: uiText('Light') },
  { value: 'system', label: uiText('System') },
];

const listeners = new Set<(theme: ThemePref) => void>();

/**
 * Saves the theme through main, which sets nativeTheme and so the page's
 * prefers-color-scheme: every window repaints at once. The palette and the
 * Settings control both come through here, so each hears the other's change.
 */
export async function setThemePref(theme: ThemePref): Promise<void> {
  const prefs = await window.ordewell.prefs.set('theme', theme);
  for (const listener of listeners) listener(prefs.theme);
}

export function onThemePref(listener: (theme: ThemePref) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * A theme switch repaints every colour at once, but a surface whose
 * background transitions would fade there from the old theme, a flash of it
 * for that transition's length. While html.theme-switching is set no
 * transition runs (frame.css): it is set as the scheme flips, the styles are
 * worked out at once with the new colours, and it comes off a frame later,
 * when nothing is left to transition from. Hearing the scheme itself covers
 * every switch: this window's, another window's, and the system's.
 */
export function holdTransitionsOnThemeSwitch(): () => void {
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  let frame = 0;
  const onChange = (): void => {
    const root = document.documentElement;
    root.classList.add('theme-switching');
    void getComputedStyle(root).color;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => root.classList.remove('theme-switching'));
  };
  scheme.addEventListener('change', onChange);
  return () => {
    scheme.removeEventListener('change', onChange);
    cancelAnimationFrame(frame);
    document.documentElement.classList.remove('theme-switching');
  };
}
