import { textHead } from '../utils/textCut';

/** The longest text a field is exported with, in UTF-16 units. */
export const MAX_TEXT = 8192;
/**
 * Read past the limit and thrown away again once masked. A cut can part a
 * credential from the name or the other half a rule knows it by, and what is
 * left of it then sits in these last characters.
 */
const MARGIN = 1024;
const MAX_RAW = MAX_TEXT + MARGIN;

/** Characters all open spans may hold between them, so many quiet sessions cannot add up. */
export class TextPool {
  constructor(public free = 4 * 1024 * 1024) {}
}

/** `text` in memory of its own: a slice keeps the whole string it was cut from alive. */
const detached = (text: string) => Buffer.from(text, 'utf16le').toString('utf16le');

/**
 * One field's text while its span is open. It is bounded as it arrives and
 * masked only once whole, so a secret split between two chunks is still seen.
 */
export class Draft {
  private settled = '';
  private live = '';
  private cut = false;
  private liveCut = false;

  constructor(private readonly pool: TextPool) {}

  private take(text: string): { text: string; cut: boolean } {
    const room = Math.max(0, Math.min(MAX_RAW - this.settled.length - this.live.length, this.pool.free));
    const cut = text.length > room;
    const kept = cut ? detached(textHead(text, room)) : text;
    this.pool.free -= kept.length;
    return { text: kept, cut };
  }

  /** The next chunk of text that may still be restated whole. */
  stream(text: string) {
    const taken = this.take(text);
    this.live += taken.text;
    this.liveCut ||= taken.cut;
  }

  /** A whole message, which stands in for the chunks it was streamed in. */
  settle(text: string) {
    this.retract();
    const taken = this.take(this.settled ? '\n\n' + text : text);
    this.settled += taken.text;
    this.cut ||= taken.cut;
  }

  /** The whole field, whatever it held. */
  replace(text: string) {
    this.clear();
    this.settle(text);
  }

  retract() {
    this.pool.free += this.live.length;
    this.live = '';
    this.liveCut = false;
  }

  clear() {
    this.retract();
    this.pool.free += this.settled.length;
    this.settled = '';
    this.cut = false;
  }

  seal(mask: (text: string) => string): { text: string; cut: boolean } {
    const raw = this.settled && this.live ? this.settled + '\n\n' + this.live : this.settled + this.live;
    const cut = this.cut || this.liveCut;
    this.clear();
    const masked = mask(raw);
    const safe = cut ? masked.slice(0, -MARGIN) : masked;
    if (!cut && safe.length <= MAX_TEXT) return { text: safe, cut: false };
    return { text: textHead(safe, MAX_TEXT) + '… [truncated]', cut: true };
  }
}

const QUOTED_PATH = /(["'`])(?:file:|~|\.{0,2}[\\/]|[A-Za-z]:[\\/])(?:(?!\1)[^\r\n])*\1/g;
const WORD = /[^\s"'`<>{}()[\],;|=]+/g;
// A slash; a drive; a share or an escaped backslash; a backslash that is no JSON escape; a name with an extension; a dotfile.
const PATH_LIKE = /\/|^[A-Za-z]:\\|\\\\\w|\\(?![nrtbfu"\\])|[\w-]\.[A-Za-z][\w-]{0,9}(?!\w)|^\.[A-Za-z]/;

/**
 * `text` with everything that reads as a path or a file name hidden. It errs
 * towards hiding, so a URL or `and/or` goes too. A path with spaces is whole
 * only in quotes, and a bare name with no extension cannot be told from a word.
 */
export function hidePaths(text: string): string {
  return text.replace(QUOTED_PATH, '$1[path]$1').replace(WORD, word => PATH_LIKE.test(word) ? '[path]' : word);
}
