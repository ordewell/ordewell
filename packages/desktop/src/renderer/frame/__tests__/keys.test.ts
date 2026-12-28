import { describe, expect, it } from 'vitest';
import { formatChord, isNumberShortcut, matchesChord, parseChord, sidebarKeys, type KeyEventLike } from '../keys';

const key = (init: Partial<KeyEventLike> & Pick<KeyEventLike, 'key'>): KeyEventLike =>
  ({ code: '', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...init });

describe('keys', () => {
  it('reads Mod as Command on macOS and Control elsewhere', () => {
    const chord = parseChord('Mod+K');
    expect(matchesChord(chord, key({ key: 'k', metaKey: true }), true)).toBe(true);
    expect(matchesChord(chord, key({ key: 'k', ctrlKey: true }), true)).toBe(false);
    expect(matchesChord(chord, key({ key: 'k', ctrlKey: true }), false)).toBe(true);
    expect(matchesChord(chord, key({ key: 'k', metaKey: true }), false)).toBe(false);
  });

  it('keeps Ctrl as Control on a Mac', () => {
    expect(matchesChord(parseChord('Ctrl+`'), key({ key: '`', code: 'Backquote', ctrlKey: true }), true)).toBe(true);
  });

  it('matches by the physical key when Shift or a layout changes what it types', () => {
    expect(matchesChord(parseChord('Mod+Shift+A'), key({ key: 'A', shiftKey: true, metaKey: true }), true)).toBe(true);
    expect(matchesChord(parseChord('Ctrl+`'), key({ key: 'Dead', code: 'Backquote', ctrlKey: true }), false)).toBe(true);
    expect(matchesChord(parseChord('Mod+1'), key({ key: '&', code: 'Digit1', ctrlKey: true }), false)).toBe(true);
  });

  describe('the digits', () => {
    /** What the top row's first keys say as they are pressed, and with Shift. */
    const BOARDS: Record<string, [code: string, plain: string, shifted: string][]> = {
      American: [['Digit1', '1', '!'], ['Digit2', '2', '@'], ['Digit6', '6', '^']],
      French: [['Digit1', '&', '1'], ['Digit2', 'é', '2'], ['Digit6', '-', '6']],
      Italian: [['Digit1', '1', '!'], ['Digit2', '2', '"'], ['Digit6', '6', '&']],
      German: [['Digit1', '1', '!'], ['Digit2', '2', '"'], ['Digit6', '6', '&']],
    };
    for (const [board, keys] of Object.entries(BOARDS)) {
      it(`are the keys of the top row on a ${board} keyboard`, () => {
        for (const mac of [true, false]) {
          const held = mac ? { metaKey: true } : { ctrlKey: true };
          for (const [code, plain, shifted] of keys) {
            const digit = code.slice(-1);
            const hits = (init: Partial<KeyEventLike> & { key: string }): string[] => [...'123456789'].filter((n) => matchesChord(parseChord(`Mod+${n}`), key({ code, ...held, ...init }), mac));
            expect(hits({ key: plain })).toEqual([digit]);
            // Where Shift is how the digit is written, it may be held; elsewhere that is another chord.
            expect(hits({ key: shifted, shiftKey: true })).toEqual(shifted === digit ? [digit] : []);
          }
        }
      });
    }

    it('are the numeric keypad\'s too, but not with Num Lock off, nor for the sidebar, where Alt and the keypad write a character on Windows', () => {
      expect(matchesChord(parseChord('Mod+2'), key({ key: '2', code: 'Numpad2', ctrlKey: true }), false)).toBe(true);
      expect(matchesChord(parseChord('Mod+2'), key({ key: 'ArrowDown', code: 'Numpad2', ctrlKey: true }), false)).toBe(false);
      expect(matchesChord(parseChord('Alt+2'), key({ key: '2', code: 'Numpad2', altKey: true }), false)).toBe(false);
    });

    it('open the sidebar with Option too on a Mac, and with Alt alone elsewhere, so AltGr writes what it wrote', () => {
      expect([sidebarKeys(1, true), sidebarKeys(1, false)].map((keys, i) => formatChord(parseChord(keys), i === 0))).toEqual(['⌥⌘1', 'Alt+1']);
      expect(matchesChord(parseChord(sidebarKeys(1, true)), key({ key: '¡', code: 'Digit1', metaKey: true, altKey: true }), true)).toBe(true);
      expect(matchesChord(parseChord(sidebarKeys(2, false)), key({ key: 'é', code: 'Digit2', altKey: true }), false)).toBe(true);
      // AltGr+2 on a French and AltGr+3 on an Italian keyboard, as Windows reports it.
      for (const [typed, code] of [['~', 'Digit2'], ['#', 'Digit3']]) expect(isNumberShortcut(key({ key: typed, code, ctrlKey: true, altKey: true }), false)).toBe(false);
    });

    it('are told from what a terminal is typed', () => {
      expect(isNumberShortcut(key({ key: '8', code: 'Digit8', ctrlKey: true }), false)).toBe(true);
      expect(isNumberShortcut(key({ key: '4', code: 'Digit4', altKey: true }), false)).toBe(true);
      expect(isNumberShortcut(key({ key: '5', code: 'Digit5', altKey: true }), false)).toBe(false);
      expect(isNumberShortcut(key({ key: '0', code: 'Digit0', ctrlKey: true }), false)).toBe(false);
      expect(isNumberShortcut(key({ key: '3', code: 'Digit3', ctrlKey: true }), true)).toBe(false);
      expect(isNumberShortcut(key({ key: '3', code: 'Digit3' }), true)).toBe(false);
    });
  });

  it('wants every modifier exactly', () => {
    expect(matchesChord(parseChord('Mod+K'), key({ key: 'k', metaKey: true, shiftKey: true }), true)).toBe(false);
  });

  it('writes a chord as each platform does', () => {
    expect(formatChord(parseChord('Mod+Shift+A'), true)).toBe('⇧⌘A');
    expect(formatChord(parseChord('Mod+Shift+A'), false)).toBe('Ctrl+Shift+A');
    expect(formatChord(parseChord('Mod+Shift+Enter'), true)).toBe('⇧⌘⏎');
    expect(formatChord(parseChord('Ctrl+Tab'), false)).toBe('Ctrl+Tab');
  });
});
