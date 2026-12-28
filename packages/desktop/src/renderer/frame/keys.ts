/**
 * Shortcuts written once for every platform: `Mod` is ⌘ on macOS and Ctrl
 * elsewhere, as docs/desktop/design.md's keyboard table writes them. `Ctrl`
 * is the Control key everywhere, for the two shortcuts that are Control on a
 * Mac too (Ctrl+` and Ctrl+Tab).
 */
export interface Chord {
  mod: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  /** Lower case, as `KeyboardEvent.key` names it: "k", "1", "`", "\\", "enter", "tab". */
  key: string;
}

export function parseChord(text: string): Chord {
  const parts = text.split('+');
  // "Mod++" would be a plus; no shortcut here uses one, so the last part is the key.
  const key = (parts.pop() ?? '').toLowerCase();
  const mods = new Set(parts.map((part) => part.toLowerCase()));
  return { mod: mods.has('mod'), ctrl: mods.has('ctrl'), shift: mods.has('shift'), alt: mods.has('alt'), key };
}

/** The key a layout-independent code stands for, where Shift or a dead key would change `key`. */
const CODES: Readonly<Record<string, string>> = {
  Backquote: '`',
  Backslash: '\\',
  Comma: ',',
  Enter: 'enter',
  NumpadEnter: 'enter',
  Tab: 'tab',
};

function keyOf(event: Pick<KeyboardEvent, 'key' | 'code'>): string[] {
  const keys = [event.key.toLowerCase()];
  const coded = CODES[event.code] ?? /^Digit(\d)$/.exec(event.code)?.[1] ?? /^Key([A-Z])$/.exec(event.code)?.[1]?.toLowerCase();
  if (coded) keys.push(coded);
  return keys;
}

const DIGIT = /^\d$/;

/**
 * The digit a key stands for: what it types, else its place in the top row,
 * where a French keyboard has & and é and writes the digits with Shift. The
 * numeric keypad counts by what it types alone, which with Num Lock off is no
 * digit.
 */
function digitOf(event: Pick<KeyboardEvent, 'key' | 'code'>): string | undefined {
  return DIGIT.test(event.key) ? event.key : /^Digit(\d)$/.exec(event.code)?.[1];
}

export type KeyEventLike = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>;

export function matchesChord(chord: Chord, event: KeyEventLike, mac: boolean): boolean {
  const meta = mac && chord.mod;
  const ctrl = chord.ctrl || (!mac && chord.mod);
  if (event.metaKey !== meta || event.ctrlKey !== ctrl || event.altKey !== chord.alt) return false;
  if (DIGIT.test(chord.key)) {
    // Alt and the keypad write a character by its number on Windows.
    if (chord.alt && event.code.startsWith('Numpad')) return false;
    const shiftWritesIt = event.shiftKey && !chord.shift && event.code.startsWith('Digit') && DIGIT.test(event.key);
    return (event.shiftKey === chord.shift || shiftWritesIt) && digitOf(event) === chord.key;
  }
  return event.shiftKey === chord.shift && keyOf(event).includes(chord.key);
}

/** The tabs a number key goes to; 9 is the last one, as in browsers. */
export const TAB_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

export function tabKeys(number: number): string {
  return `Mod+${number}`;
}

/** The sidebar views with a number of their own: Sessions, Explorer, Changes, Git. */
const SIDEBAR_NUMBERS = [1, 2, 3, 4] as const;

/**
 * A sidebar view's keys: the tab keys with Option on a Mac. Not Ctrl+Alt
 * elsewhere, which is AltGr on many keyboards and types a character with a
 * digit: Alt alone, which no menu here and no common window manager takes.
 */
export function sidebarKeys(number: number, mac: boolean): string {
  return mac ? `Mod+Alt+${number}` : `Alt+${number}`;
}

/** Whether a key press is one of the number shortcuts, so a view that takes every key, the terminal, lets it by. */
export function isNumberShortcut(event: KeyEventLike, mac: boolean): boolean {
  return [...TAB_NUMBERS.map(tabKeys), ...SIDEBAR_NUMBERS.map((number) => sidebarKeys(number, mac))]
    .some((keys) => matchesChord(parseChord(keys), event, mac));
}

const MAC_GLYPHS: Readonly<Record<string, string>> = { enter: '⏎', tab: '⇥' };

/** A shortcut as the platform writes it: "⌘⇧A" on macOS, "Ctrl+Shift+A" elsewhere. */
export function formatChord(chord: Chord, mac: boolean): string {
  const key = chord.key.length === 1 ? chord.key.toUpperCase() : chord.key[0].toUpperCase() + chord.key.slice(1);
  if (mac) {
    return `${chord.ctrl ? '⌃' : ''}${chord.alt ? '⌥' : ''}${chord.shift ? '⇧' : ''}${chord.mod ? '⌘' : ''}${MAC_GLYPHS[chord.key] ?? key}`;
  }
  return [chord.ctrl || chord.mod ? 'Ctrl' : '', chord.alt ? 'Alt' : '', chord.shift ? 'Shift' : '', key].filter(Boolean).join('+');
}

export function isMac(platform: string): boolean {
  return platform === 'darwin';
}
