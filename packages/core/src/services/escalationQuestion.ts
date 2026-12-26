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
/** What is read of a message: far more than is kept, and no way to hold up the list, which is derived on every status update. */
const READ_CHARS = 100_000;

/** A question mark that ends something: not one in a link or an operator. */
const ASKS = /[?؟](?=["'”’»)\]*_`]*(?:\s|$))|？/;
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE = /\u001b\[[0-9;?]{0,32}[A-Za-z]/g;
/** Controls, and format characters but the joiners and direction marks that Arabic, Hebrew, Persian and emoji are written with. */
const UNSEEN = /(?![\n\u200c-\u200f\u061c])[\p{Cc}\p{Cf}]/gu;

/** Cleaned before it is redacted, so a key split by a character nobody sees is still found. */
function plain(text: string): string {
  const seen = textTail(text, READ_CHARS).replace(TERMINAL_ESCAPE, '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, ' ').replace(UNSEEN, '');
  return redactAgentText(seen).trim();
}

/** `**bold**` and `# heading` as the words they mark; a glob's stars stay. */
const unmarked = (text: string): string => text.replace(/^#{1,6} +/gm, '').replace(/\*\*(?=[\p{L}\p{N}"'(])([^*\n]{1,240})\*\*/gu, '$1');

interface Block { text: string; asks: boolean; code: boolean }

/** Paragraphs, a fenced block being one whatever it holds. */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let lines: string[] = [];
  let fenced = false;
  const end = (code: boolean): void => {
    const block = lines.join('\n').trim();
    if (block) blocks.push({ text: block, code, asks: !code && ASKS.test(block) });
    lines = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      if (!fenced) end(false);
      lines.push(line);
      if (fenced) end(true);
      fenced = !fenced;
    } else if (!fenced && !line.trim()) end(false);
    else lines.push(line);
  }
  end(fenced);
  return blocks;
}

/** Where the question starts: the paragraphs that ask, the last run of them, or without one what was said last. */
function fromTheQuestion(text: string): string {
  const blocks = blocksOf(text);
  let start = blocks.length - 1;
  while (start >= 0 && !blocks[start].asks) start--;
  if (start < 0) {
    start = blocks.length - 1;
    while (start > 0 && blocks[start].code) start--;
  }
  while (start > 0 && blocks[start].asks && blocks[start - 1].asks) start--;
  const asked = blocks.slice(start).map((block) => block.text).join('\n\n');
  const mark = ASKS.exec(asked);
  if (!mark || fits(asked.slice(0, mark.index + 1))) return asked;
  // What leads up to it is too long to show: the sentence that asks, or its end.
  const before = asked.slice(0, mark.index);
  const sentence = Math.max(before.lastIndexOf('\n'), ...['. ', '! ', '。'].map((stop) => before.lastIndexOf(stop)));
  const from = asked.slice(sentence + 1).trimStart();
  return mark.index - sentence <= ASK_CHARS ? from : lastWords(before, asked.slice(mark.index));
}

/** The last words before a question mark with no sentence short enough around it. */
function lastWords(before: string, rest: string): string {
  const end = textTail(before, ASK_CHARS - 2);
  const word = end.indexOf(' ');
  return word >= 0 ? `…${end.slice(word + 1)}${rest}` : `…${end}${rest}`;
}

const fits = (text: string): boolean => text.length <= ASK_CHARS && text.split('\n').filter((line) => line.trim()).length <= ASK_LINES;

/** `text` in a few lines, blank ones left out. */
function cut(text: string): string {
  const lines = text.split('\n').filter((line) => line.trim()).map((line) => line.trimEnd());
  const few = lines.slice(0, ASK_LINES).join('\n');
  if (few.length > ASK_CHARS) return `${textHead(few, ASK_CHARS).trimEnd()}…`;
  return lines.length > ASK_LINES ? `${few}…` : few;
}

/** The question a runner's last message asks; undefined when it said nothing. */
export function questionOf(said: string | undefined): EscalationQuestion | undefined {
  const text = said === undefined ? '' : plain(said);
  if (!text) return undefined;
  if (fits(text)) return { ask: cut(unmarked(text)) };
  // A question is at the end of what was said, so a bound takes the start.
  return { ask: cut(unmarked(fromTheQuestion(text))), whole: text.length > WHOLE_CHARS ? `…${textTail(text, WHOLE_CHARS)}` : text };
}

/** The first thing to do of a task that is the person's own. */
export function firstStepOf({ userSteps, description, prompt }: Pick<Task, 'userSteps' | 'description' | 'prompt'>): EscalationQuestion | undefined {
  const steps = [...userSteps ?? []].filter((step) => step.instruction.trim()).sort((a, b) => a.order - b.order);
  const next = steps.find((step) => !step.completed) ?? steps[0];
  const text = plain(next?.instruction ?? (description.trim() || prompt || ''));
  if (!text) return undefined;
  const whole = steps.length > 1 ? plain(steps.map((step, i) => `${i + 1}. ${step.instruction.trim()}`).join('\n')) : text;
  // Steps are read from the first, so theirs is the end a bound takes.
  const kept = whole.length > WHOLE_CHARS ? `${textHead(whole, WHOLE_CHARS)}…` : whole;
  const ask = cut(unmarked(text));
  return steps.length > 1 || !fits(text) ? { ask, whole: kept } : { ask };
}
