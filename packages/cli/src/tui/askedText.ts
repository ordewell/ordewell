import type { Escalation } from '@ordewell/core';
import { visibleQuestion, visibleRequest } from './ansi';

/** What Arabic, Hebrew, Persian and emoji are written with: a question keeps them as they are, as core does (`questionOf`). */
const JOINERS = /([\u200c-\u200f\u061c])/;

/**
 * The words of a wait as they may be drawn. What the person is asked, a tool
 * request, a script or a question, is answered from this text, so nothing of it
 * is dropped. Any other wait's words are a report, returned as they came for
 * `sanitize` to clean where they are drawn.
 */
export function askedText({ kind, question }: Pick<Escalation, 'kind' | 'question'>, text: string): string {
  if (kind === 'approval' || kind === 'unapproved') return visibleRequest(text);
  if (kind === 'checkpoint') return visibleQuestion(text);
  if (kind !== 'input' && !question) return text;
  return text.split(JOINERS).map((part, i) => (i % 2 === 1 ? part : visibleQuestion(part))).join('');
}
