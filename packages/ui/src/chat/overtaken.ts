import { createContext } from 'react';
import type { DisplayBlock } from '@ordewell/core';

/** The supervisor's message a merge has come after, by its block: its header says so, since its words may still ask for that merge. */
export const OvertakenContext = createContext<string | undefined>(undefined);

/** Ordewell's own line for a merge, whoever asked for it (core's `describeExecution` and automatic merging, and the notice an older one wrote). */
const MERGED = /merged the run's work into your branch|^Merged \S+ into (your|the) checked-out branch|^Ordewell setting: auto-merged/i;

const bySupervisor = (block: DisplayBlock): boolean => block.type === 'message' && block.role === 'supervisor';
const tellsOfMerge = (block: DisplayBlock): boolean => block.type === 'message' && block.role === 'system' && MERGED.test(block.text);

/**
 * The supervisor's last message where the run was merged after it, told by the
 * conversation's own line or, for a merge made with git or cleared up by a
 * sweep, which leaves none, by the plan's `mergedRun`.
 */
export function overtakenByMerge(blocks: readonly DisplayBlock[], mergedRun: string | undefined): string | undefined {
  let last = blocks.length - 1;
  while (last >= 0 && !bySupervisor(blocks[last])) last -= 1;
  if (last < 0) return undefined;
  const merged = blocks.slice(last + 1).some(tellsOfMerge) || (mergedRun !== undefined && !blocks.slice(0, last).some(tellsOfMerge));
  return merged ? blocks[last].id : undefined;
}
