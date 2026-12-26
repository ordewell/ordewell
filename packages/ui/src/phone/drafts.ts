import type { KeptDraft } from '../chat/touch';

/** Where words are written in a session: the main planner's chat, a new session's goal, the notes on Needs you and the answers to subplanners' questions, a subplanner's chat, or a task's. */
export const CHAT = 'chat';
export const GOAL = 'goal';
export const NEEDS = 'needs';
export const ANSWERS = 'answers';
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

  private write(where: string, text: string): void {
    if ((this.held.get(where) ?? '') === text) return;
    if (text === '') this.held.delete(where);
    else this.held.set(where, text);
    this.keep(this.held.size === 0 ? '' : JSON.stringify(Object.fromEntries(this.held)));
  }
}

function readDrafts(text: string | undefined): Map<string, string> {
  if (!text) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(text) as object).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return new Map();
  }
}
