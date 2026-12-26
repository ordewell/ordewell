import type { Task } from '../models/Task';
import { redactAgentText } from '../utils/redactSecrets';
import { textHead, textTail } from '../utils/textCut';

/**
 * What a wait asks of the person, in its asker's own words (ADR-0053): the end
 * of a runner's last message, or the step of a task that is theirs to do. It is
 * untrusted text, for a surface to draw as text. It is no part of the reason or
 * the guide, which a notification may say on a locked screen (ADR-0088).
 */
export interface EscalationQuestion {
  /** The question itself, in a few lines. */
  ask: string;
  /** All that was said, up to a bound, where `ask` is not all of it. */
  whole?: string;
}

const ASK_LINES = 4;
const ASK_CHARS = 240;
const WHOLE_CHARS = 4_000;
/** What is read of a text: far more than is kept, and no way to hold up the list. */
const READ_CHARS = 32_000;
/** How much may stand between two questions asked together, such as the options of the first. */
const BETWEEN_CHARS = 120;

/** A question mark that ends something, not one in a link; Greek asks with a semicolon. */
const ASKS = /[?؟](?![\p{L}\p{N}=&%./#_-])|？|\u037e|(?<=\p{Script=Greek});/gu;
/** Where a sentence ends, but for a list's number and a common abbreviation. */
const ENDS = /(?<!\b(?:\d{1,3}|e\.g|i\.e|etc|vs|cf|approx))[.!](?=\s)|[?؟](?=\s)|[。！？]|\n/giu;
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE = /\u001b\[[0-9;?]{0,32}[A-Za-z]/g;
/** Controls, and format characters but the joiners and direction marks that Arabic, Hebrew, Persian and emoji are written with. */
const UNSEEN = /(?![\n\u200c-\u200f\u061c])[\p{Cc}\p{Cf}]/gu;
/** Every character a reader does not see, those too. */
const INVISIBLE = /(?!\n)[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Cleaned before it is redacted, so a key split by a character nobody sees, or
 * by bold, is still found. Where one is, the joiners go with it.
 */
function plain(text: string): string {
  const seen = text.replace(TERMINAL_ESCAPE, '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, ' ').replace(UNSEEN, '')
    // `**bold**` as the words it marks; a glob's stars stay.
    .replace(/\*\*(?=[\p{L}\p{N}"'(])([^*\n]{1,240})\*\*/gu, '$1');
  const bare = seen.replace(INVISIBLE, '');
  const redacted = redactAgentText(bare);
  return (redacted === bare ? redactAgentText(seen) : redacted).trim();
}

/** The end of a long text, from a whole word on: a key cut in two would match no rule. */
function ending(text: string): string {
  return text.length > READ_CHARS ? textTail(text, READ_CHARS).replace(/^\S*/, '') : text;
}

/** `text` with its code as long and with nothing in it to read, so a mark in it asks nothing. */
function withoutCode(text: string): string {
  let fenced = false;
  return text.split('\n').map((line) => {
    const fence = /^\s*(?:```|~~~)/.test(line);
    const code = fence || fenced;
    if (fence) fenced = !fenced;
    return code ? '`'.repeat(line.length) : line.replace(/`[^`]*`/g, (inline) => '`'.repeat(inline.length));
  }).join('\n');
}

/** What was said last that is no code, for a message that asks with no question mark. */
function lastParagraph(text: string, read: string): string {
  const starts = [0, ...[...read.matchAll(/\n[ ]*\n/g)].map((gap) => gap.index + gap[0].length)];
  const start = starts.reverse().find((at) => /[^`\s]/.test(read.slice(at).split(/\n[ ]*\n/, 1)[0])) ?? 0;
  return text.slice(start);
}

/** From where the question starts: the last one, with those asked just before it. */
function fromTheQuestion(text: string): string {
  const read = withoutCode(text);
  const marks = [...read.matchAll(ASKS)].map((mark) => mark.index);
  const last = marks.at(-1);
  if (last === undefined) return lastParagraph(text, read);
  const ends = [...read.matchAll(ENDS)].map((end) => end.index);
  let end = ends.length - 1;
  const sentence = (mark: number): number => {
    while (end >= 0 && ends[end] >= mark) end--;
    return end < 0 ? 0 : ends[end] + 1;
  };
  let start = sentence(last);
  for (let i = marks.length - 2; i >= 0 && start - marks[i] <= BETWEEN_CHARS; i--) start = Math.min(start, sentence(marks[i]));
  // With what leads up to it in its own paragraph, where there is room.
  const paragraph = text.lastIndexOf('\n\n', start) + 1;
  if (fits(text.slice(paragraph, last + 1))) start = paragraph;
  const first = marks.find((mark) => mark >= start) ?? last;
  return first - start < ASK_CHARS ? text.slice(start).trimStart() : lastWords(text.slice(start, first), text.slice(first));
}

/** The last words before a question mark whose sentence is too long to show. */
function lastWords(before: string, rest: string): string {
  const end = textTail(before, ASK_CHARS - 2);
  return `…${end.slice(end.indexOf(' ') + 1)}${rest}`;
}

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim()).map((line) => line.trimEnd());
const fits = (text: string): boolean => text.length <= ASK_CHARS && linesOf(text).length <= ASK_LINES;

/** `text` in a few lines, blank ones left out, and a heading as its words. */
function cut(text: string): string {
  const lines = linesOf(text).map((line) => line.replace(/^#{1,6} +/, ''));
  const few = lines.slice(0, ASK_LINES).join('\n');
  if (few.length > ASK_CHARS) return `${textHead(few, ASK_CHARS).trimEnd()}…`;
  return lines.length > ASK_LINES ? `${few}…` : few;
}

/** The question a runner's last message asks; undefined when it said nothing. */
export function questionOf(said: string): EscalationQuestion | undefined {
  const text = plain(ending(said));
  if (!text) return undefined;
  if (fits(text)) return { ask: cut(text) };
  // A question is at the end of what was said, so a bound takes the start.
  return { ask: cut(fromTheQuestion(text)), whole: text.length > WHOLE_CHARS ? `…${textTail(text, WHOLE_CHARS)}` : text };
}

/** The first thing to do of a task that is the person's own. */
export function firstStepOf({ userSteps, description, prompt }: Pick<Task, 'userSteps' | 'description' | 'prompt'>): EscalationQuestion | undefined {
  const steps = [...userSteps ?? []].filter((step) => step.instruction.trim()).sort((a, b) => a.order - b.order);
  const next = steps.find((step) => !step.completed) ?? steps[0];
  // Read from the first on, so theirs is the end a bound takes.
  const read = (words: string): string => plain(textHead(words, READ_CHARS));
  const text = read(next?.instruction ?? (description.trim() || prompt || ''));
  if (!text) return undefined;
  if (steps.length <= 1 && fits(text)) return { ask: cut(text) };
  const whole = steps.length > 1 ? read(steps.map((step, i) => `${i + 1}. ${step.instruction.trim()}`).join('\n')) : text;
  return { ask: cut(text), whole: whole.length > WHOLE_CHARS ? `${textHead(whole, WHOLE_CHARS)}…` : whole };
}
