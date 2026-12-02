import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdTransitionsOnThemeSwitch } from '../themePref';

/** The page's prefers-color-scheme, flipped as main's nativeTheme would flip it. */
function colorScheme(): { flip(): void } {
  const target = new EventTarget();
  vi.stubGlobal('matchMedia', vi.fn(() => Object.assign(target, { matches: true, media: '(prefers-color-scheme: dark)' })));
  return { flip: () => target.dispatchEvent(new Event('change')) };
}

afterEach(() => { vi.unstubAllGlobals(); document.documentElement.className = ''; });

// UI audit F13: a card with a background transition faded from the old theme for 30-60ms.
describe('holdTransitionsOnThemeSwitch', () => {
  it('turns transitions off for the frame a theme switch is drawn in, and back on at the next', async () => {
    const scheme = colorScheme();
    const off = holdTransitionsOnThemeSwitch();
    const root = document.documentElement;
    expect(root).not.toHaveClass('theme-switching');

    scheme.flip();
    expect(root).toHaveClass('theme-switching');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(root).not.toHaveClass('theme-switching');

    off();
    scheme.flip();
    expect(root).not.toHaveClass('theme-switching');
  });
});
