import { isInterruptedWait, redactAgentText, type Escalation, type EscalationKind, type PushKind, type PushNotice } from '@ordewell/core';

/** One thing to tell a phone of. */
export type News = { session: string; goal: string } & (
  | { kind: 'wait'; wait: Pick<Escalation, 'id' | 'kind' | 'task' | 'reason' | 'options' | 'guide'> }
  /** `merge`: what it landed waits for Merge all. */
  | { kind: 'ended'; merge: boolean }
);

/** The kinds of wait a phone is told of (ADR-0088, "What is told"). The rest wait where the person put them, or go with the run's end. */
const TOLD: { readonly [K in EscalationKind]?: PushKind } = {
  input: 'needs-you', checkpoint: 'needs-you', planner: 'needs-you', approval: 'needs-you', 'merge-gate': 'needs-you', 'by-hand': 'needs-you', 'usage-limit': 'needs-you',
  failed: 'failed', 'out-of-rounds': 'failed',
  'blocked-run': 'blocked', conflict: 'blocked', 'landing-failed': 'blocked', 'files-changed': 'blocked',
};

export const isTold = (kind: EscalationKind): boolean => TOLD[kind] !== undefined;

type Wait = Extract<News, { kind: 'wait' }>['wait'];

/** A task a restart cut waits for the person and did not fail (ADR-0081). */
const toldAs = (wait: Wait): PushKind => (isInterruptedWait(wait) ? 'needs-you' : TOLD[wait.kind] ?? 'needs-you');

/** Said in place of the guide's line, which for these repeats a runner's own words or names a folder: a locked screen may show it. */
const OWN_WORDS: { readonly [K in EscalationKind]?: string } = {
  failed: 'It failed.',
  'out-of-rounds': 'Its loop ran out of rounds.',
  'landing-failed': 'Its work could not land.',
  'merge-gate': 'It needs work that is not merged yet.',
};

const TITLE_BYTES = 120;
const BODY_BYTES = 400;
const READ_CHARS = 4_000;
/** What a task's name keeps, however long what is said of it. */
const NAME_BYTES = 60;
/** Which of several kinds a notice is, the first that is in it. */
const FIRST: readonly PushKind[] = ['needs-you', 'failed', 'blocked', 'finished'];

/**
 * The words of one notice for everything in `news`, which is one session's and not empty. Never a
 * wait's `reason`: it holds the command a runner asks to run, and the text of a
 * question.
 */
export function noticeOf(news: readonly News[]): Pick<PushNotice, 'kind' | 'title' | 'body' | 'session'> {
  const kinds = new Set(news.map((one) => (one.kind === 'ended' ? 'finished' : toldAs(one.wait))));
  const kind = FIRST.find((first) => kinds.has(first)) ?? 'needs-you';
  const [{ goal, session }] = news;
  const body = news.length > 1 ? cut(`${counted(news)}: ${news.map(nameOf).join(', ')}`, BODY_BYTES) : lineOf(news[0], BODY_BYTES);
  return { kind, title: cut(plain(goal), TITLE_BYTES) || 'Ordewell', body, session };
}

function lineOf(one: News, most: number): string {
  if (one.kind === 'ended') return one.merge ? 'The run ended. Its work waits for you to merge it.' : 'The run ended.';
  const { kind, task, guide } = one.wait;
  const why = (isInterruptedWait(one.wait) ? 'It was interrupted.' : OWN_WORDS[kind]) ?? guide?.why ?? (kind === 'checkpoint' ? 'It asks you a question.' : 'It waits for you.');
  if (!task) return cut(why, most);
  // The task's name gives way, never what is wanted of the person.
  const rest = `: ${why}`;
  return cut(`${cut(nameOf(one), Math.max(most - bytes(rest), NAME_BYTES))}${rest}`, most);
}

function counted(news: readonly News[]): string {
  if (news.every((one) => one.kind === 'wait' && isInterruptedWait(one.wait))) return `${news.length} tasks interrupted`;
  return news.every((one) => one.kind === 'wait' && toldAs(one.wait) === 'failed') ? `${news.length} tasks failed` : `${news.length} things wait for you`;
}

function nameOf(one: News): string {
  if (one.kind === 'ended') return 'the end of the run';
  const { task, kind } = one.wait;
  if (task) return `${task.ref} ${plain(task.title)}`;
  return kind === 'planner' ? 'the planner' : 'the run';
}

/** One line without control or bidi characters, and without what looks like a secret. */
function plain(text: string): string {
  // A goal can be a whole document, and only its start is ever shown.
  return redactAgentText(text.slice(0, READ_CHARS)).replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** `text` in at most `most` UTF-8 bytes, cut between characters as a reader sees them. */
function cut(text: string, most: number): string {
  if (bytes(text) <= most) return text;
  let kept = '';
  let size = bytes('…');
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    size += bytes(segment);
    if (size > most) break;
    kept += segment;
  }
  return `${kept.trimEnd()}…`;
}
