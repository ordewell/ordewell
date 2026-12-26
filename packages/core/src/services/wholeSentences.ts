/**
 * Whether a message holds a quote as whole sentences or lines of it (ADR-0067
 * R1). A piece of a sentence can say the opposite of the sentence, "skip the
 * review" out of "You must never skip the review.", so only whole ones are the
 * user's words. Where it is in doubt whether something ends a sentence or a
 * line, it does not: the longer unit is asked for.
 *
 * Offsets are into the message with its whitespace squeezed.
 */

export const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

export interface Span {
  start: number;
  end: number;
}

/** A line this wide that ends no sentence was wrapped, whatever opens the next. */
const WRAPPED = 60;
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

const ELLIPSIS = /\s*(?:\[\s*(?:…|\.{3})\s*\]|\(\s*(?:…|\.{3})\s*\)|…|\.{3,})\s*/;
const MARKER = /^(?:(?<item>(?:[-*+•‣◦–—●○·⁃∙▪▫■□►▶➤]|\d{1,3}[.)]|[A-Za-z]\)|[a-z]\.)\s+(?:\[[ xX]\]\s+)?|・\s*)|(?<heading>#{1,6}\s+))/;
/** A mark that opens an item and says something of it, as "❌" does: a quote keeps it. */
const SIGN = /^(?:[✓✗✘✕]|\p{Extended_Pictographic})/u;
/** A title set in bold. */
const BOLD = /^(\*\*|__)[^*_]*[^*_.!?。！？]\1$/;
/** A rule drawn across, which ends what is above it. */
const RULE = /^[-–—_*=~ ]{3,}$/;
const TERMINATOR = /[.!?…。！？｡؟۔।॥։።]/;
const UNSPACED = /[。！？｡]/;
/** A terminator a quote may leave off. A question mark is not one: without it a question reads as an order. */
const DROPPABLE = /^[.!。！｡]$/;
const ENDED = /[.!?…。！？｡؟۔।॥։።]["'”’»«“」』)\]}*_`]*$/;
const INTRODUCES = /[:：]["'”’»」』)\]*_`]*$/;
const UNFINISHED = /[:：,;，、；\-–—]["'”’»」』)\]*_`]*$/;
const CONTINUES = /[,;，、；\-–—]$/;

/** Words a full stop follows without ending a sentence. Dotted ones, "e.g", are known by their shape. */
const ABBREVIATIONS = new Set([
  'al', 'approx', 'appx', 'art', 'bsp', 'bzw', 'ca', 'cf', 'co', 'corp', 'dept', 'dott', 'dr', 'ecc', 'eg', 'ej', 'env', 'es', 'esp',
  'etc', 'ex', 'excl', 'fig', 'ggf', 'ie', 'inc', 'incl', 'ing', 'jr', 'ltd', 'max', 'min', 'misc', 'mr', 'mrs', 'ms', 'no', 'nr',
  'ave', 'blvd', 'capt', 'col', 'est', 'ft', 'gen', 'gov', 'hon', 'lt', 'mt', 'rd', 'rev', 'sgt',
  'jan', 'feb', 'mar', 'apr', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'núm', 'pag', 'pp', 'prof', 'ref', 'resp', 'sec', 'sig', 'sr', 'sra', 'st', 'tel', 'ud', 'uds', 'usw', 'ver', 'viz', 'vol', 'vs',
]);

interface Line {
  text: string;
  /** Where it starts in the squeezed message. */
  at: number;
  indent: number;
  /** The length of its bullet, number or heading mark. */
  marker: number;
  item: boolean;
  heading: boolean;
  /** A blank line came before it. */
  gap: boolean;
}

function linesOf(message: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  let gap = false;
  for (const raw of message.split(/\r\n|[\r\n\u2028\u2029]/)) {
    const text = squeeze(raw);
    if (!text) {
      gap = true;
      continue;
    }
    const mark = MARKER.exec(text);
    lines.push({
      text, at, gap,
      indent: raw.length - raw.trimStart().length,
      marker: mark?.[0].length ?? 0,
      item: mark?.groups?.item !== undefined || SIGN.test(text),
      heading: mark?.groups?.heading !== undefined || BOLD.test(text),
    });
    at += text.length + 1;
    gap = false;
  }
  return lines;
}

/** Whether a line closes a sentence: the stop of an abbreviation, "e.g.", does not. */
function closes(text: string): boolean {
  if (!ENDED.test(text)) return false;
  return !(/(?<!\.)\.$/.test(text) && abbreviated(text.slice(-41, -1), ''));
}

/** Whether a line break only wraps the sentence that runs over it. */
function wraps(line: Line, next: Line): boolean {
  if (next.gap || next.item || next.heading || RULE.test(line.text) || RULE.test(next.text)) return false;
  if (CONTINUES.test(line.text) || (line.item && next.indent > line.indent)) return true;
  if (closes(line.text) || INTRODUCES.test(line.text)) return false;
  if (line.text.length + (line.text.match(WIDE)?.length ?? 0) >= WRAPPED) return true;
  if (/^\p{Ll}/u.test(next.text)) return /^\p{Lu}/u.test(line.text.slice(line.marker)) || ENDED.test(next.text);
  // A script with no capitals shows a new sentence by nothing but the stop before it.
  return /^\p{Lo}/u.test(next.text) && ENDED.test(next.text);
}

/** The line after the list that starts at `from`: its items, what is indented under them, and a word between two. */
function listEnd(lines: readonly Line[], from: number, indent: number): number {
  let end = from;
  while (lines[end] && (lines[end].item || lines[end].indent > indent || (!ENDED.test(lines[end].text) && lines[end + 1]?.item))) end++;
  return end;
}

/**
 * The line after the paragraph that starts at `from`, and after each further one
 * where they go on as lone unfinished lines, which is a list with no marks.
 */
function paragraphsEnd(lines: readonly Line[], from: number): number {
  const paragraphEnd = (start: number) => {
    let end = start + 1;
    while (lines[end] && !lines[end].gap && !lines[end].heading) end++;
    return end;
  };
  let end = paragraphEnd(from);
  let unfinished = end === from + 1 && !ENDED.test(lines[from].text);
  while (unfinished && lines[end] && !lines[end].heading && paragraphEnd(end) === end + 1) {
    unfinished = !ENDED.test(lines[end].text);
    end++;
  }
  return end;
}

/**
 * The stretches a lead-in governs: a line that ends with a colon, a heading, or
 * an unfinished line a list hangs from. A quote starting inside one would leave
 * out what it is said under, as "skip the review" under "Never do these:", and a
 * quote ending with the lead-in would leave out what qualifies it.
 */
function governed(lines: readonly Line[]): Span[] {
  const regions: Span[] = [];
  // How far paragraphs already reach: a lead-in inside them adds nothing, and a long paste has many.
  let reached = 0;
  lines.forEach((lead, i) => {
    const next = lines[i + 1];
    if (!next) return;
    // An item's run-on line, indented past the next item, introduces nothing.
    const hangs = next.item && (lead.item ? next.indent > lead.indent && !next.gap : next.indent >= lead.indent);
    if (!(INTRODUCES.test(lead.text) || lead.heading || (hangs && !ENDED.test(lead.text)))) return;
    let end = i + 1;
    if (lead.item) {
      while (lines[end] && lines[end].indent > lead.indent) end++;
      if (end === i + 1) return;
    } else if (next.item || next.indent > lead.indent) {
      end = listEnd(lines, i + 1, lead.indent);
    } else if (i + 1 >= reached) {
      reached = end = paragraphsEnd(lines, i + 1);
    }
    const last = lines[end - 1];
    regions.push({ start: next.at, end: end === i + 1 ? next.at : last.at + last.text.length });
  });
  return regions;
}

const WORD = /[\p{L}\p{N}]/u;
/** Each closing mark, with the marks it closes. */
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{', '"': '"', '`': '`', '”': '“„”', '“': '„', '»': '«', '«': '»', '」': '「', '』': '『', "'": "'", '’': '‘', '‘': '‚' };
const OPENERS = '([{"`“”„«»「『‘‚';

/** Follows quotes and brackets, inside which nothing ends a sentence; whether the mark at `at` was one. */
function paired(open: string[], text: string, at: number): boolean {
  const char = text[at];
  const before = text[at - 1] ?? ' ';
  const after = text[at + 1] ?? ' ';
  const top = open.at(-1);
  // An apostrophe is inside a word or ends one, "users'"; a quote mark opens before a word.
  const apostrophe = char === "'" || char === '’';
  if (top !== undefined && CLOSERS[char]?.includes(top) && !(apostrophe && (before === ' ' || WORD.test(after)))) open.pop();
  else if (char === "'" && !WORD.test(before) && after !== ' ') open.push(char);
  // ":(" is a face and 13" a size.
  else if (OPENERS.includes(char) && !(char === '(' && /[:;]-?$/.test(text.slice(Math.max(0, at - 2), at))) && !(char === '"' && /\d/.test(before))) open.push(char);
  else return false;
  return true;
}

function abbreviated(before: string, after: string): boolean {
  const word = before.replace(/["'”’)\]}*_`]+$/, '').match(/[\p{L}\p{N}.]*$/u)?.[0] ?? '';
  if (/^(\p{L}{1,2}\.)+\p{L}{1,2}$/u.test(word) || /^[A-Za-z]$/.test(word) || ABBREVIATIONS.has(word.toLowerCase())) return true;
  // With no capital to mark the next sentence, a short word is taken for an abbreviation.
  return /^[\p{Ll}\p{N}]/u.test(after) && [...word].length < 4;
}

interface Cuts {
  text: string;
  starts: ReadonlySet<number>;
  ends: ReadonlySet<number>;
}

/** The sentence ends inside `block`, a run of wrapped lines at `base`. */
function sentencesOf(block: string, base: number, starts: Set<number>, ends: Set<number>): void {
  const open: string[] = [];
  for (let i = 0; i < block.length; i++) {
    if (paired(open, block, i) || !TERMINATOR.test(block[i])) continue;
    let marks = i + 1;
    while (marks < block.length && TERMINATOR.test(block[marks])) marks++;
    const run = block.slice(i, marks);
    let end = marks;
    while (end < block.length && (/['’*_)\]}»」』]/.test(block[end]) || (/["`“”‘]/.test(block[end]) && open.length > 0))) {
      paired(open, block, end);
      end++;
    }
    const at = i;
    i = end - 1;
    const spaced = UNSPACED.test(run) || end === block.length || block[end] === ' ';
    // Trailing off, "...", is no end of a sentence.
    if (!spaced || open.length > 0 || /\.\.|…/.test(run)) continue;
    // Only the words beside the stop are read: a whole block each time is slow on a pasted log.
    const after = block.slice(end, end + 3).trimStart();
    if (run === '.' && abbreviated(block.slice(Math.max(0, at - 40), at), after)) continue;
    // Past a closing quote or bracket, a small letter carries the sentence on: 'say "done." before the tests'.
    if (end > marks && /^\p{Ll}/u.test(after)) continue;
    // A mark standing alone, "use the ! operator", ends a sentence only before a capital, as French spacing does.
    if (block[at - 1] === ' ' && !/^\p{Lu}/u.test(after)) continue;
    ends.add(base + end);
    starts.add(base + (block[end] === ' ' ? end + 1 : end));
    if (end === at + 1 && DROPPABLE.test(run)) ends.add(base + at);
  }
}

function cutsOf(message: string): Cuts {
  const lines = linesOf(message);
  const text = lines.map((line) => line.text).join(' ');
  const starts = new Set<number>();
  const ends = new Set<number>();
  for (let i = 0; i < lines.length;) {
    const first = lines[i];
    let block = first.text;
    while (lines[i + 1] && wraps(lines[i], lines[i + 1])) block += ` ${lines[++i].text}`;
    i++;
    starts.add(first.at);
    starts.add(first.at + first.marker);
    sentencesOf(block, first.at, starts, ends);
    if (UNFINISHED.test(block)) continue;
    const end = first.at + block.length;
    ends.add(end);
    if (DROPPABLE.test(block.slice(-1)) && !TERMINATOR.test(block.slice(-2, -1))) ends.add(end - 1);
  }
  const regions = governed(lines);
  let region = 0;
  let governedTo = 0;
  for (const at of [...starts].sort((a, b) => a - b)) {
    while (region < regions.length && regions[region].start <= at) governedTo = Math.max(governedTo, regions[region++].end);
    if (at < governedTo) starts.delete(at);
  }
  for (const { start } of regions) ends.delete(start - 1);
  // Nothing is cut off where the message itself starts and ends.
  starts.add(0);
  ends.add(text.length);
  // A quote is trimmed, so no unit of it starts or ends on a space, as beside a mark that stands apart.
  return {
    text,
    starts: new Set([...starts].map((at) => (text[at] === ' ' ? at + 1 : at))),
    ends: new Set([...ends].map((at) => (text[at - 1] === ' ' ? at - 1 : at))),
  };
}

/** The first place from `from` where `part` stands whole. */
function find({ text, starts, ends }: Cuts, part: string, from: number): Span | undefined {
  for (let start = text.indexOf(part, from); start !== -1; start = text.indexOf(part, start + 1)) {
    const end = start + part.length;
    if (starts.has(start) && ends.has(end)) return { start, end };
  }
  return undefined;
}

const says = (part: string) => /[\p{L}\p{N}]/u.test(part);

/**
 * Each way `message` holds `quote` whole: one span, or, for a quote with an
 * ellipsis between whole sentences, one for each part in the order they stand.
 */
export function wholeMatches(message: string, quote: string): Span[][] {
  const text = squeeze(message);
  const whole = squeeze(quote);
  const split = whole.split(ELLIPSIS);
  // Most quotes asked about are in no message, which is told without reading its sentences.
  if (!text.includes(whole) && !split.every((part) => text.includes(part))) return [];
  const cuts = cutsOf(message);
  const chain = (parts: readonly string[]): Span[][] => {
    const matches: Span[][] = [];
    if (!parts.every(says)) return matches;
    for (let first = find(cuts, parts[0], 0); first; first = find(cuts, parts[0], first.start + 1)) {
      const spans = [first];
      for (const part of parts.slice(1)) {
        const next = find(cuts, part, spans.at(-1)!.end);
        if (!next) return matches;
        spans.push(next);
      }
      matches.push(spans);
    }
    return matches;
  };
  // The user's own "..." is matched as written before it is read as an ellipsis.
  const verbatim = chain([whole]);
  return verbatim.length > 0 ? verbatim : chain(split);
}

export const holdsWhole = (message: string, quote: string) => wholeMatches(message, quote).length > 0;

/** Where `message` holds `quote` only as pieces of its sentences or lines: those, whole, as to quote instead. */
export function wholeOf(message: string, quote: string): string | undefined {
  const squeezed = squeeze(quote);
  const all = squeeze(message);
  const parts = all.includes(squeezed) ? [squeezed] : squeezed.split(ELLIPSIS).filter(Boolean);
  if (parts.length === 0 || !parts.every((part) => says(part) && all.includes(part))) return undefined;
  const { text, starts, ends } = cutsOf(message);
  const spans: Span[] = [];
  let from = 0;
  for (const part of parts) {
    let start = text.indexOf(part, from);
    if (start === -1) return undefined;
    let end = start + part.length;
    from = end;
    while (!starts.has(start)) start--;
    while (!ends.has(end)) end++;
    if (ends.has(end + 1) && DROPPABLE.test(text[end] ?? '')) end++;
    const last = spans.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  }
  const joined = spans.map(({ start, end }) => text.slice(start, end)).join(' ... ');
  // The user's own dots would be read as ellipses there: then the one stretch from the first to the last.
  return holdsWhole(message, joined) ? joined : text.slice(spans[0].start, spans.at(-1)!.end);
}
