import { createContext, useContext } from 'react';

/**
 * A surface used with fingers and an on-screen keyboard (the phone). Return
 * makes a new line, since the button sends; no key is named in a hint; and
 * what is set up on the computer (planner, runners, run settings, editing the
 * plan's cards) is not drawn. It says less, too: how a run uses git is behind a
 * disclosure, and a plan being written is not shown as the JSON it is.
 */
export interface TouchSurface {
  /** The built-in slash commands it has, without the slash. */
  commands: ReadonlySet<string>;
}

/** Null on every surface with a keyboard and a pointer. */
export const TouchContext = createContext<TouchSurface | null>(null);

export function useTouch(): TouchSurface | null {
  return useContext(TouchContext);
}
