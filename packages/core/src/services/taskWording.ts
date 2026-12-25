import type { Task } from '../models/Task';

/** Words that change how a title reads and not what it asks for. */
const FILLER: ReadonlySet<string> = new Set(['a', 'an', 'the', 'to', 'for', 'of', 'in', 'on', 'and', 'with']);

/** A script without spaces between its words is read a character at a time. "C++" and "C#" are words. */
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}+#]+/gu;

/** What `text` says, less its case, punctuation, filler and plurals. */
function wordsOf(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(WORD) ?? [])
    .filter((word) => !FILLER.has(word))
    .map((word) => (word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word));
}

const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length > 0 && a.join(' ') === b.join(' ');

/** How much of two texts is the same words, from 0 to 1. */
function overlap(a: readonly string[], b: readonly string[]): number {
  const left = new Map<string, number>();
  for (const word of a) left.set(word, (left.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of b) {
    const count = left.get(word) ?? 0;
    if (count > 0) { shared++; left.set(word, count - 1); }
  }
  return a.length + b.length === 0 ? 1 : (2 * shared) / (a.length + b.length);
}

/** What a task is told to do, whatever its type keeps that in. */
export const workOf = (t: Task): string => t.prompt ?? t.goal ?? t.script ?? t.commands?.map((argv) => argv.join(' ')).join('\n') ?? t.userSteps?.map((s) => s.instruction).join('\n') ?? t.description;

/**
 * Whether `t` is `was` with its wording touched up. One word can be the whole
 * difference between two tasks ("Add login", "Add logout", "Add login tests"),
 * and planners write every prompt of a plan alike, so a title that gained,
 * lost or swapped a word is not taken for the old one however near its prompt is.
 */
export function reworded(t: Task, was: Task): boolean {
  if (t.type !== was.type) return false;
  if (t.prompt !== undefined && was.prompt !== undefined && sameWords(wordsOf(t.prompt), wordsOf(was.prompt))) return true;
  return sameWords(wordsOf(t.title), wordsOf(was.title)) && overlap(wordsOf(workOf(t)), wordsOf(workOf(was))) >= 0.5;
}
