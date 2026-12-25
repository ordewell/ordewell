import type { IsolationPreview } from '../interfaces/IWorktreeIsolation';

/** For a folder with files in it. The first only reads, so a first try changes nothing. */
const FOR_FILES = [
  'Review this project and list the five riskiest places. Change no files.',
  'Add tests for the part of this project that has the fewest',
  'Bring the README up to date with what the code does',
] as const;

/** For an empty folder, where there is nothing to review yet. */
const FOR_EMPTY = [
  'Build a command-line to-do list, with tests',
  'Build a one-page website for a small bakery',
  'Build a script that finds duplicate files in a folder, with tests',
] as const;

/** Every goal a first screen may offer, so an input can tell one it was filled with from the user's own words. */
export const EXAMPLE_GOALS: readonly string[] = [...FOR_FILES, ...FOR_EMPTY];

/** The goals to try that suit the folder; none until it has been read, since a wrong one is worse than a late one. */
export function exampleGoalsFor(folder: Pick<IsolationPreview, 'status' | 'emptyFolder'> | null | undefined): readonly string[] {
  if (!folder || folder.status === 'failed') return [];
  return folder.emptyFolder ? FOR_EMPTY : FOR_FILES;
}
