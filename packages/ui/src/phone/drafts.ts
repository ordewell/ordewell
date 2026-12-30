import type { HeldFile } from '../chat/fileDraft';
import type { KeptDraft } from '../chat/touch';
import { TaskSends, type TaskSent } from '../host/taskSends';
import type { KeptSends, SentWords } from './sending';

/** Where words are written in a session: the main planner's chat, a new session's goal, the notes on Needs you, the answers to subplanners' questions and to the plan's own, a subplanner's chat, or a task's. */
export const CHAT = 'chat';
export const GOAL = 'goal';
/** The id a goal was last sent under, while it may stand: a later screen has an id of its own, and could start it twice. */
export const GOAL_SENT = 'goal/sent';
export const NEEDS = 'needs';
export const ANSWERS = 'answers';
export const PLAN_ANSWERS = 'answers/plan';
export const childChat = (childId: string): string => `child/${childId}`;
export const taskChat = (childId: string | undefined, taskId: string): string => `task/${childId ?? ''}/${taskId}`;

/**
 * What a person typed and did not send, by where. The app ends the page when
 * its screen is left, so it holds them, unread and in memory alone, and hands
 * them to the session's next page (SessionDrafts.swift).
 */
export class PhoneDrafts {
  private readonly held: Map<string, string>;

  constructor(private readonly keep: (text: string) => void = () => undefined, was?: string) {
    this.held = readDrafts(was);
  }

  of(where: string): KeptDraft {
    return { read: () => this.held.get(where) ?? '', write: (text) => this.write(where, text) };
  }

  /** The files attached there, kept beside the words: by id, and by what the computer keeps already. Not their pictures, which are large beside words written at every letter. */
  filesOf(where: string): readonly HeldFile[] {
    return readFiles(this.held.get(FILES + where));
  }

  writeFiles(where: string, files: readonly HeldFile[]): void {
    this.write(FILES + where, files.length === 0 ? '' : JSON.stringify(files.map(({ preview: _preview, ...file }) => file)));
  }

  /** Every file in any draft. */
  files(): readonly HeldFile[] {
    return [...this.held].flatMap(([where, text]) => (where.startsWith(FILES) ? readFiles(text) : []));
  }

  /** What was sent from there and is not known to have arrived. */
  sending(where: string): KeptSends {
    return {
      read: () => JSON.parse(this.held.get(SENDING + where) ?? '[]') as SentWords[],
      write: (sends) => this.write(SENDING + where, sends.length === 0 ? '' : JSON.stringify(sends)),
    };
  }

  private readonly toTasks = new Map<string, TaskSends>();

  /** As {@link sending}, of what was sent to a task: one for the page, whoever draws the task. */
  sendsTo(where: string): TaskSends {
    let sends = this.toTasks.get(where);
    if (!sends) {
      sends = new TaskSends({
        read: () => JSON.parse(this.held.get(SENDING + where) ?? '[]') as TaskSent[],
        write: (sent) => this.write(SENDING + where, sent.length === 0 ? '' : JSON.stringify(sent)),
      });
      this.toTasks.set(where, sends);
    }
    return sends;
  }

  private write(where: string, text: string): void {
    if ((this.held.get(where) ?? '') === text) return;
    if (text === '') this.held.delete(where);
    else this.held.set(where, text);
    this.keep(this.held.size === 0 ? '' : JSON.stringify(Object.fromEntries(this.held)));
  }
}

const FILES = 'files/';
const SENDING = 'sending/';

/** The page's own words, as every draft is. */
function readFiles(text: string | undefined): readonly HeldFile[] {
  return text === undefined ? [] : JSON.parse(text) as HeldFile[];
}

function readDrafts(text: string | undefined): Map<string, string> {
  if (!text) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(text) as object).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return new Map();
  }
}
