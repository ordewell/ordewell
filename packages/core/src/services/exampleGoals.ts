import type { IsolationPreview } from '../interfaces/IWorktreeIsolation';

/** For a folder with code in it. The first only reads, so a first try changes nothing. Every goal here fits one line of the first screen. */
const FOR_CODE = [
  "List this project's five riskiest places. Change nothing.",
  'Add tests for the part of this project that has the fewest',
  'Bring the README up to date with what the code does',
] as const;

/** For a folder of documents or data. The first only reads here too. */
const FOR_FILES = [
  'List what is unclear or outdated here. Change nothing.',
  'Write a one-page summary of what is in this folder',
  'Build a one-page website from what is in this folder',
] as const;

/** For an empty folder, where there is nothing to review yet. */
const FOR_EMPTY = [
  'Build a command-line to-do list',
  'Build a one-page website for a small bakery',
  'Build a script that finds duplicate files in a folder',
] as const;

/** Every goal a first screen may offer, so an input can tell one it was filled with from the user's own words. */
export const EXAMPLE_GOALS: readonly string[] = [...FOR_CODE, ...FOR_FILES, ...FOR_EMPTY];

/** The goals to try that suit the folder; none until it has been read, since a wrong one is worse than a late one. */
export function exampleGoalsFor(folder: Pick<IsolationPreview, 'status' | 'emptyFolder' | 'code'> | null | undefined): readonly string[] {
  if (!folder || folder.status === 'failed') return [];
  if (folder.emptyFolder) return FOR_EMPTY;
  return folder.code ? FOR_CODE : FOR_FILES;
}
