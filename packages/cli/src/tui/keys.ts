import { sanitize } from './ansi';

export interface Key {
  name: string;
  /** Only set for `name: 'char'` — the literal text the user typed. */
  char?: string;
  /** Only set for `name: 'paste'` — a whole bracketed paste, line endings normalized. */
  text?: string;
  /**
   * Only set for the mouse keys — `scrollup`/`scrolldown`, `mousedown`,
   * `mousedrag` and `mouseup` — as the 1-based cell the pointer was over.
   */
  col?: number;
  row?: number;
}

const CONTROL: Record<string, string> = {
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x1b': 'escape',
  '\x01': 'ctrl-a',
  '\x03': 'ctrl-c',
  '\x04': 'ctrl-d',
  '\x05': 'ctrl-e',
  '\x07': 'ctrl-g',
  '\x0b': 'ctrl-k',
  '\x0c': 'ctrl-l',
  '\x0e': 'ctrl-n',
  '\x0f': 'ctrl-o',
  '\x10': 'ctrl-p',
  '\x12': 'ctrl-r',
  '\x13': 'ctrl-s',
  '\x14': 'ctrl-t',
  '\x15': 'ctrl-u',
  '\x17': 'ctrl-w',
  '\x18': 'ctrl-x',
  '\x19': 'ctrl-y',
};

const ESCAPES: Record<string, string> = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1bOH': 'home',
  '\x1bOF': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1b[3~': 'delete',
  '\x1b[5~': 'pageup',
  '\x1b[6~': 'pagedown',
  '\x1b[Z': 'shift-tab',
  // No keys: the window came to the front or left it (see terminal.ts).
  '\x1b[I': 'focusin',
  '\x1b[O': 'focusout',
  // xterm-style Alt modifier (3), used by most Linux terminals.
  '\x1b[1;3C': 'alt-right',
  '\x1b[1;3D': 'alt-left',
  '\x1b[3;3~': 'alt-delete',
  // Common rxvt/macOS configurations.
  '\x1b[3C': 'alt-right',
  '\x1b[3D': 'alt-left',
  '\x1bf': 'alt-right',
  '\x1bb': 'alt-left',
  '\x1bd': 'alt-delete',
  '\x1b\x7f': 'alt-backspace',
  '\x1b\b': 'alt-backspace',
  '\x1b\x1b[C': 'alt-right',
  '\x1b\x1b[D': 'alt-left',
  // Shift+Enter: SS3 form used by many terminfo entries, and the CSI form
  // xterm sends under modifyOtherKeys=2 or the Kitty keyboard protocol
  // (see terminal.ts). Plain VTE-based terminals (GNOME Terminal, Konsole,
  // xterm, Terminator) support neither, so Shift+Enter there is byte-for-byte
  // identical to Enter — Alt+Enter below is the one that actually works
  // everywhere, since "Meta sends escape" is universal.
  '\x1bOM': 'shift-enter',
  '\x1b[2;2~': 'shift-enter',
  '\x1b[13;2u': 'shift-enter',
  '\x1b[13;2~': 'shift-enter',
  // Alt+Enter: ESC followed by the plain Enter byte.
  '\x1b\r': 'alt-enter',
  '\x1b\n': 'alt-enter',
};

// Decode mouse reports — the wheel, and the press/drag/release a selection is
// made of. Only arrive while mouse capture is on — see terminal.ts.
//
// A button byte is a bit field, not an enum: 64 marks the wheel, the low two
// bits pick the direction, and shift (4), alt (8), ctrl (16) and the motion
// flag (32) ride on top. Comparing the whole number against 64/65 therefore
// dropped every Shift/Alt/Ctrl+wheel notch and every report a terminal chose to
// tag as motion — masking is what makes the wheel work regardless of which
// modifiers happen to be held.
const WHEEL_FLAG = 64;
const BUTTON_MASK = 0b11;
const MOTION_FLAG = 32;
const MOUSE_MODIFIERS = 4 | 8 | 16 | MOTION_FLAG;

// Which button is being reported lives in the low two bits. SGR names the
// button on release too and marks the release itself with a lowercase final
// byte; X10 and urxvt have no such byte, and spend the fourth button code on
// "something was let go" instead — so a release there cannot say which.
const LEFT_BUTTON = 0;
const X10_RELEASE = 0b11;

/**
 * One decoded report, whichever encoding it arrived in. `released` is what only
 * SGR can tell us up front; the other two encodings say it through the button
 * code instead. Middle and right are left as `unknown` — the same thing every
 * non-wheel report used to be — since nothing above this reads them yet.
 */
function mouseKey(button: number, col: number, row: number, released = false): Key {
  if ((button & WHEEL_FLAG) !== 0) return wheelKey(button, col, row);
  if (released || (button & BUTTON_MASK) === X10_RELEASE) return { name: 'mouseup', col, row };
  if ((button & BUTTON_MASK) !== LEFT_BUTTON) return { name: 'unknown' };
  return { name: (button & MOTION_FLAG) !== 0 ? 'mousedrag' : 'mousedown', col, row };
}

function wheelKey(button: number, col: number, row: number): Key {
  if ((button & WHEEL_FLAG) === 0) return { name: 'unknown' };
  switch (button & ~MOUSE_MODIFIERS & (WHEEL_FLAG | BUTTON_MASK)) {
    case WHEEL_FLAG: return { name: 'scrollup', col, row };
    case WHEEL_FLAG | 1: return { name: 'scrolldown', col, row };
    // 66/67 are the horizontal wheel. Nothing here scrolls sideways, so they
    // are dropped on purpose rather than falling through to `unknown`, which
    // the overlays treat as "some key" and would use to close themselves.
    default: return { name: 'wheelignored' };
  }
}

// The three encodings a terminal might use, in the order they are worth
// trying: SGR (1006) is what terminal.ts asks for, urxvt (1015) is what some
// builds answer with instead, and X10 is the unnegotiated fallback every
// terminal understands — tmux forwards it verbatim when 1006 is not honored.
// eslint-disable-next-line no-control-regex
const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
// eslint-disable-next-line no-control-regex
const URXVT_MOUSE = /^\x1b\[(\d+);(\d+);(\d+)M$/;
const X10_PREFIX = '\x1b[M';
/** X10 packs button, column and row as single bytes biased by 32. */
const X10_BIAS = 32;

function decodeMouse(seq: string): Key | undefined {
  const sgr = SGR_MOUSE.exec(seq);
  if (sgr) return mouseKey(Number(sgr[1]), Number(sgr[2]), Number(sgr[3]), sgr[4] === 'm');

  const urxvt = URXVT_MOUSE.exec(seq);
  if (urxvt) return mouseKey(Number(urxvt[1]) - X10_BIAS, Number(urxvt[2]), Number(urxvt[3]));

  if (seq.startsWith(X10_PREFIX) && seq.length === X10_PREFIX.length + 3) {
    const bytes = [0, 1, 2].map((n) => seq.charCodeAt(X10_PREFIX.length + n) - X10_BIAS);
    return mouseKey(bytes[0], bytes[1], bytes[2]);
  }

  return undefined;
}

/**
 * The Kitty keyboard protocol's CSI-u form, which terminal.ts asks for with
 * its "disambiguate" flag: `CSI <unicode code>;<mods> u`. Only a key that
 * produces no text arrives this way — Escape above all, and every Ctrl
 * shortcut — and terminals that report text keys as escapes too send Enter,
 * Tab and Backspace here. Without this decode they all fall through to
 * `unknown`, which leaves an overlay with no key that cancels it.
 *
 * The modifier field is one plus a bit field: shift (1), alt (2), ctrl (4),
 * with super/hyper/meta/lock bits above those.
 *
 * The code may carry two more after colons, `<code>:<shifted>:<base>`, from
 * the "alternate keys" flag: the base is the key at that place on a US
 * keyboard, so Ctrl+С on a Cyrillic layout, whose code is `с` (1089), is still
 * known as Ctrl+C.
 */
// eslint-disable-next-line no-control-regex
const CSI_U = /^\x1b\[(\d+)(?::\d*(?::(\d+))?)?(?:;(\d+))?u$/;
const KITTY_SHIFT = 1;
const KITTY_ALT = 2;
const KITTY_CTRL = 4;
const KITTY_LOCKS = 64 | 128;

/** The keypad has codes of its own under the protocol: its Enter and its arrows no longer arrive as the main keys' do. */
const KEYPAD_ENTER = 57414;
const KEYPAD: Record<number, string> = {
  57417: 'left',
  57418: 'right',
  57419: 'up',
  57420: 'down',
  57421: 'pageup',
  57422: 'pagedown',
  57423: 'home',
  57424: 'end',
  57426: 'delete',
};

function decodeKitty(seq: string): Key | undefined {
  const match = CSI_U.exec(seq);
  if (!match) return undefined;
  const mods = Number(match[3] ?? 1) - 1;
  const shift = (mods & KITTY_SHIFT) !== 0;
  const alt = (mods & KITTY_ALT) !== 0;
  const ctrl = (mods & KITTY_CTRL) !== 0;
  // Only for a shortcut on a key outside ASCII: on a Latin layout that moves the letters (AZERTY), the letter is the one meant.
  const own = Number(match[1]);
  const code = own > 0x7f && match[2] !== undefined && (ctrl || alt) ? Number(match[2]) : own;

  if (code === 27) return { name: 'escape' };
  if (code === 13 || code === KEYPAD_ENTER) return { name: shift ? 'shift-enter' : alt ? 'alt-enter' : 'enter' };
  if (code === 9) return { name: shift ? 'shift-tab' : 'tab' };
  if (code === 127 || code === 8) return { name: alt ? 'alt-backspace' : 'backspace' };
  const keypad = KEYPAD[code];
  if (keypad) return { name: keypad };

  if (code >= 97 && code <= 122) {
    const letter = String.fromCharCode(code);
    if (ctrl) return { name: `ctrl-${letter}` };
    if (alt) return { name: ESCAPES[`\x1b${letter}`] ?? `alt-${letter}` };
    return { name: 'char', char: shift ? letter.toUpperCase() : letter };
  }
  // A text key is a Unicode scalar outside the surrogate range, and not one of
  // the protocol's own functional keys (the BMP private-use block): fromCodePoint
  // throws above U+10FFFF, and a garbled code would otherwise kill the process
  // out of the stdin handler.
  const text = code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    && !(code >= 0xe000 && code <= 0xf8ff);
  if (text && !ctrl && !alt) return { name: 'char', char: String.fromCodePoint(code) };
  // Ctrl+Space and the protocol's own functional keys (modifier presses,
  // keypad) have no binding here; naming them avoids typing their code.
  return { name: 'unknown' };
}

// eslint-disable-next-line no-control-regex
const CSI_MODIFIED = /^\x1b\[(\d+);(\d+)([A-Z~])$/;

/**
 * An arrow, Home, Page Up and their like as the protocol sends them while Caps
 * Lock or Num Lock is on, which it counts as modifiers of every key that types
 * no text: Up is `CSI 1;129A` under Num Lock. Read as the key without the lock.
 */
function withoutLocks(seq: string): string {
  const match = CSI_MODIFIED.exec(seq);
  if (!match) return seq;
  const [, number, modifiers, final] = match;
  const mods = (Number(modifiers) - 1) & ~KITTY_LOCKS;
  if (mods !== 0) return `\x1b[${number};${mods + 1}${final}`;
  if (final === '~') return `\x1b[${number}~`;
  return number === '1' ? `\x1b[${final}` : seq;
}

/**
 * One raw stdin chunk to one key event. Unrecognised escape sequences become
 * `unknown` rather than `char` so stray terminal reports (bracketed paste,
 * mouse, cursor position) never leak into the input buffer as garbage text.
 */
export function decodeKey(seq: string): Key {
  const escaped = ESCAPES[withoutLocks(seq)];
  if (escaped) return { name: escaped };

  const control = CONTROL[seq];
  if (control) return { name: control };

  const kitty = decodeKitty(seq);
  if (kitty) return kitty;

  if (seq.startsWith('\x1b[')) {
    const mouse = decodeMouse(seq);
    if (mouse) return mouse;
  }

  if (seq.startsWith('\x1b')) return { name: 'unknown' };

  // A C0 byte with no entry in CONTROL is still a key, not text: as `char` it
  // is typed invisibly into the editor (sanitize drops it at draw time) and
  // sent inside the goal. Ctrl-Z is the worst of them — raw mode has no
  // SIGTSTP, so the suspend key would silently type a byte.
  // eslint-disable-next-line no-control-regex
  if (seq.length === 1 && /[\x00-\x1f\x7f]/.test(seq)) return { name: 'unknown' };

  return { name: 'char', char: seq };
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * Everything between the bracketed-paste markers is data, never keystrokes —
 * that is the whole point of the mode: a pasted newline must not act as enter.
 * It goes through the same door every other piece of text the TUI did not write
 * itself does, so a paste cannot smuggle an escape sequence into the editor —
 * see `sanitize`, which drops whole sequences rather than only their ESC.
 */
function pasteKey(raw: string): Key {
  return { name: 'paste', text: sanitize(raw) };
}

/**
 * A stateful chunk decoder: like `splitKeys`, but aware of bracketed paste,
 * which can span many stdin chunks — the state is the paste collected so far,
 * carried until the end marker arrives (even split across two chunks).
 */
export function createKeyDecoder(): (chunk: string) => Key[] {
  let paste: string | null = null;
  let pending = '';

  return (chunk) => {
    const keys: Key[] = [];
    let rest = pending + chunk;
    pending = '';

    while (rest.length > 0) {
      if (paste !== null) {
        const combined = paste + rest;
        const end = combined.indexOf(PASTE_END);
        if (end === -1) {
          paste = combined;
          return keys;
        }
        keys.push(pasteKey(combined.slice(0, end)));
        paste = null;
        rest = combined.slice(end + PASTE_END.length);
        continue;
      }

      const start = rest.indexOf(PASTE_START);
      if (start === -1) {
        const split = splitPending(rest);
        keys.push(...split.keys);
        pending = split.pending;
        return keys;
      }
      if (start > 0) keys.push(...splitKeys(rest.slice(0, start)));
      paste = '';
      rest = rest.slice(start + PASTE_START.length);
    }

    return keys;
  };
}

/** Meta-letter, Meta-Backspace and Meta-Enter are two-byte sequences. */
const TWO_BYTE_META = new Set(['b', 'd', 'f', '\x7f', '\b', '\r', '\n']);

/** Parameter and intermediate bytes of a CSI, everything before its final byte. */
// eslint-disable-next-line no-control-regex
const CSI_BODY = /[\x20-\x3f]/;
const CSI_FINAL = /[@-~]/;

/**
 * How far a partial sequence is worth waiting for. A lone ESC the user pressed
 * looks exactly like the start of one, so an unbounded wait would swallow the
 * escape key until the next keystroke arrived to flush it.
 */
const MAX_PENDING = 32;

/** Sentinel from `sequenceEnd`: the chunk ran out mid-sequence. */
const INCOMPLETE = -1;

function csiEnd(chars: string[], start: number, from: number): number {
  let end = from;
  while (end < chars.length && !CSI_FINAL.test(chars[end])) {
    // A byte outside the parameter range cannot belong to this sequence, so
    // there is no final byte coming: stop here rather than wait for one.
    if (!CSI_BODY.test(chars[end])) return end;
    end += 1;
  }
  if (end >= chars.length) return end - start >= MAX_PENDING ? end : INCOMPLETE;
  return end + 1;
}

/**
 * Where the escape sequence starting at `i` ends, or `INCOMPLETE` when the
 * chunk stops partway through one. CSI/SS3 sequences run until a final byte in
 * the @–~ range; anything else after ESC is a lone escape key.
 */
function sequenceEnd(chars: string[], i: number): number {
  const next = chars[i + 1];
  if (next === undefined) return i + 1;

  if (next === '[' && chars[i + 2] === 'M') {
    // The one CSI whose length is not delimited: `M` is its final byte, and
    // the three coordinate bytes after it are data, not keystrokes. Ending
    // the sequence at `M` typed them into the editor instead.
    return i + X10_PREFIX.length + 3 <= chars.length ? i + X10_PREFIX.length + 3 : INCOMPLETE;
  }
  if (next === '[' || next === 'O') return csiEnd(chars, i, i + 2);
  if (TWO_BYTE_META.has(next)) return i + 2;
  // Some terminals encode Alt+Arrow as ESC followed by a normal arrow.
  if (next === '\x1b' && (chars[i + 2] === '[' || chars[i + 2] === 'O')) return csiEnd(chars, i, i + 3);
  return i + 1;
}

/**
 * The shared scan behind both `splitKeys` and the stateful decoder: keys, plus
 * whatever trailing bytes are the start of a sequence the chunk cut short.
 */
function splitPending(chunk: string): { keys: Key[]; pending: string } {
  const keys: Key[] = [];
  const chars = [...chunk];
  let i = 0;

  while (i < chars.length) {
    if (chars[i] !== '\x1b') {
      keys.push(decodeKey(chars[i]));
      i += 1;
      continue;
    }

    const end = sequenceEnd(chars, i);
    if (end === INCOMPLETE) return { keys, pending: chars.slice(i).join('') };
    keys.push(decodeKey(chars.slice(i, end).join('')));
    i = end;
  }

  return { keys, pending: '' };
}

/**
 * Split one raw stdin chunk into keys. A chunk can hold several keystrokes — a
 * fast typist, a held arrow key, or a paste — and an escape sequence must stay
 * whole or its letters would be typed into the input as `[A`.
 *
 * Stateless, so a chunk that ends mid-sequence has no next chunk to wait for:
 * the truncated tail is decoded now, which makes it `unknown` rather than
 * letters in the editor. `createKeyDecoder` is the one that can wait.
 */
export function splitKeys(chunk: string): Key[] {
  const { keys, pending } = splitPending(chunk);
  if (pending) keys.push(decodeKey(pending));
  return keys;
}
