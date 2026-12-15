import { createContext, type ReactNode } from 'react';
import type { IsolationMergeBlock } from '@ordewell/core';

/** A merge the user's own checkout holds back, as the inbox hands it to the host. */
export interface MergeHeld {
  heldBy: readonly IsolationMergeBlock[];
  /** The entry it sits under, for a control's name beside others like it; absent under a refusal. */
  label?: string;
  /** Under a refusal, whose words do not name the files: the host lists them. */
  listFiles?: boolean;
  /** The host's flow ended: the refusal it sits under has nothing left to say. */
  onDone?: () => void;
}

/**
 * What the host offers to clear a merge the user's checkout holds back, on
 * the user's click (Desktop's Stash and merge, ADR-0062 G8), drawn under a
 * held merge's entry and under a Merge all it refused. `null` where the host
 * offers none (VS Code): the words alone say what holds it.
 */
export const MergeHeldContext = createContext<((held: MergeHeld) => ReactNode) | null>(null);

/**
 * True while the host's own merge flow runs (Desktop's Stash and merge): an
 * entry's Merge all waits for it, as a second merge of the same work would
 * only be refused. False where the host has none.
 */
export const MergeRunningContext = createContext(false);
