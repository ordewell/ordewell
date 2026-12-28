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

const WORD = /[^\s"'\x60<>{}()[\],;|=]+/g;
// A slash of either kind; a name with an extension; a dotfile.
const PATH_LIKE = /[\\/]|[\w-]\.[A-Za-z][\w-]{0,9}(?!\w)|^\.[A-Za-z]/;
const words = (text: string) => text.replace(WORD, word => PATH_LIKE.test(word) ? '[path]' : word);

/** Each kind of quote by itself, so that one kind may stand inside another. The apostrophe of "don't" is none. */
const QUOTES = [/"/, /(?<!\p{L}(?='(?:s|t|d|m|re|ve|ll)(?![\p{L}\p{N}])))'/u, /\x60/, /[“”„«»]/];
const AFTER_QUOTED = /^(?:[,;)\]}>]|[.:!?]*\s)/;
const BEFORE_QUOTED = /[\s([{<=:,]$/;

/**
 * Hides every quoted stretch of a line that holds a separator. Which quotes
 * belong together cannot be known (an inch mark, an escaped quote, a cut), so
 * a stretch counts as outside only if both the count and its two ends say so.
 */
function hideQuoted(line: string, quote: RegExp): string {
  const parts = line.split(quote);
  if (parts.length === 1) return line;
  let shown = parts[0];
  let at = shown.length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const last = i === parts.length - 1;
    const outside = last
      // Nothing closes it: a quote that opens is one with no word before it.
      ? /[\p{L}\p{N}]$/u.test(line.slice(Math.max(0, at - 2), at)) || (i % 2 === 0 && (!part || AFTER_QUOTED.test(part)))
      : i % 2 === 0 && AFTER_QUOTED.test(part) && BEFORE_QUOTED.test(part);
    shown += line[at] + (!outside && /[\\/]/.test(part) ? '[path]' : part);
    at += 1 + part.length;
  }
  return shown;
}

/** A line break ends a quote: no path goes over one, and a stray quote then hides no more than its line. */
const hideInPlain = (text: string) =>
  words(text.split(/([\r\n]+)/).map(line => QUOTES.reduce(hideQuoted, line)).join(''));

const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
/** A separator, or what is left of one that was never escaped: `C:\new` is valid JSON too. */
const PATH_IN_JSON = /[\\/\b\f]|(?<![A-Za-z])[A-Za-z]:[\t\n\r]|%\w+%[\t\n\r]/;

function isJson(text: string): boolean {
  // A string alone is more likely a path pasted in its quotes.
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * `text` with everything that reads as a path or a file name hidden. It errs
 * towards hiding: a URL or `and/or` goes too, and a quoted string with a
 * separator goes whole. Outside quotes a path with spaces is hidden word by
 * word, and a bare name with no extension cannot be told from a word.
 */
export function hidePaths(text: string): string {
  if (!isJson(text)) return hideInPlain(text);
  // String by string in the text itself, which keeps its numbers and layout.
  return text.replace(JSON_STRING, string => {
    const value = JSON.parse(string) as string;
    const shown = PATH_IN_JSON.test(value) ? '[path]' : words(value);
    return shown === value ? string : JSON.stringify(shown);
  });
}
