import type { SlashCommandSpec } from '../shared/slashCommands';
import type { TaskSends } from '../host/taskSends';
import type { FilePort } from './fileDraft';
import type { SentFiles } from './sentFiles';
import type { SkillEntry } from './slashSuggestions';
import { createContext, useContext, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';

/** What was typed in one place and not sent, kept by whoever outlives the surface. */
export interface KeptDraft {
  read: () => string;
  write: (text: string) => void;
  /** Told when it changed, where words can come back to it while a composer drawn from it is up. */
  subscribe?: (listener: () => void) => () => void;
}

/**
 * A surface used with fingers and an on-screen keyboard (the phone). Return
 * makes a new line, since the button sends; no key is named in a hint; and
 * what is set up on the computer (planner, runners, run settings, editing the
 * plan's cards) is not drawn. It says less, too: how a run uses git is behind a
 * disclosure, and a plan being written is not shown as the JSON it is.
 */
export interface TouchSurface {
  /** The built-in slash commands its chat has, each with what it does there. */
  commands: readonly SlashCommandSpec[];
  /**
   * The project's skills a subplanner may load, for its message box. A person's
   * words load none there (ADR-0055 D20): it reads the name, and loads it itself.
   */
  childSkills?: readonly SkillEntry[];
  /** What answers a built-in typed to a subplanner, whose chat has none. */
  answerInChild?: (command: string) => string;
  /** The composer's words, where leaving the screen ends the page they are typed in. */
  draft?: KeptDraft;
  /** What a task was sent and is not known to have got, where the page may end before its answer. */
  sends?: TaskSends;
  /** What is typed and sent to the questions of the session's own plan, there too. */
  answers?: KeptDraft;
  /** The session is only drawn as it was last known. */
  behind?: boolean;
  /** Photos and PDFs for the composer, where the surface picks and holds them itself. */
  files?: FilePort;
  /** What opens the files of messages already sent. */
  sentFiles?: SentFiles;
  /** The messages in task logs whose files were removed, held as long as the page is: a log drawn again names them still. */
  removedFiles?: Set<string>;
}

/** Null on every surface with a keyboard and a pointer. */
export const TouchContext = createContext<TouchSurface | null>(null);

export function useTouch(): TouchSurface | null {
  return useContext(TouchContext);
}

/** A composer's text: what the surface kept of it at first, and given back to it as it changes. */
export function useDraftText(own?: KeptDraft): [string, Dispatch<SetStateAction<string>>] {
  const touched = useTouch()?.draft;
  const draft = own ?? touched;
  const [text, setText] = useState(() => draft?.read() ?? '');
  // Only a change is written: a composer drawn before its session opens is empty, and would clear what is kept.
  const written = useRef(text);
  useEffect(() => {
    if (text === written.current) return;
    written.current = text;
    draft?.write(text);
  }, [text, draft]);
  // What is kept changed elsewhere: the box follows, but never over newer words in it. Its own writes are told here too.
  useEffect(() => draft?.subscribe?.(() => {
    const was = written.current;
    const next = draft.read();
    if (next !== was) setText((now) => (now.trim() && now !== was ? now : next));
  }), [draft]);
  return [text, setText];
}
