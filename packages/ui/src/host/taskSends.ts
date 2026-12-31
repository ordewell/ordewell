import type { Attachment, DisplayBlock } from '@ordewell/core';
import { timesSaid } from '../shared/timesSaid';

/** A message on its way to a task, and where the task's log stood as it left. */
export interface TaskSent {
  text: string;
  files?: readonly Attachment[];
  attempt: number;
  /** The number of the log's next block: that one and any later came after the message was sent. */
  next: number;
  /** How many equal messages were still to be read by then: one more says that it arrived. */
  ahead: number;
  /** It opens an attempt of its own, whose log may begin long after the computer took it. */
  continues?: true;
  /** It answers this checkpoint, and is no message of the log's. */
  question?: string;
}

/** Where they are kept for the session's next page. */
export interface KeptTaskSends {
  read(): readonly TaskSent[];
  write(sends: readonly TaskSent[]): void;
}

/** What one attempt's log shows from the end back to `from`. */
export interface SaidIn {
  attempt: number;
  blocks: readonly DisplayBlock[];
  /** What its runner has not read yet. */
  queued: readonly { text: string; from?: string }[];
}

/** A log only grows, so a block's id is its number in it. */
export const placeOf = (id: string): number => Number(id.slice(1));

/**
 * The messages to one task that are not known to have arrived, for as long as
 * the page: its log's host may be made anew while one is on its way. The page
 * may end first, and the next one asks the log for it. Nothing is sent again.
 */
export class TaskSends {
  /** Of the pages before this one. */
  before: readonly TaskSent[];
  private own: readonly TaskSent[] = [];

  constructor(private readonly kept: KeptTaskSends) {
    this.before = kept.read();
  }

  /** Keeps a message until what is returned is called: it was taken, or its words are the box's again. */
  start(sent: TaskSent): () => void {
    const own = { ...sent, ahead: sent.ahead + timesSaid(this.own.map(({ text }) => text), sent.text) };
    this.own = [...this.own, own];
    this.keep();
    return () => {
      this.own = this.own.filter((one) => one !== own);
      this.keep();
    };
  }

  /** It is known what became of these. */
  settle(sends: readonly TaskSent[]): void {
    this.before = this.before.filter((one) => !sends.includes(one));
    this.keep();
  }

  private keep(): void {
    this.kept.write([...this.before, ...this.own]);
  }
}

/** Whether a task has the message, by what its log shows since it was sent. */
export function arrived({ text, attempt, next, ahead }: TaskSent, logs: readonly SaidIn[]): boolean {
  const texts = logs.flatMap((log) => (log.attempt < attempt ? [] : [
    ...log.blocks.flatMap((block) => (block.type === 'message' && block.role === 'user' && (log.attempt > attempt || placeOf(block.id) >= next) ? [block.text] : [])),
    ...log.queued.flatMap((message) => (message.from ? [] : [message.text])),
  ]));
  return timesSaid(texts, text) > ahead;
}
