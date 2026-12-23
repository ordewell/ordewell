import type { FileLink, ReadTarget } from '../../files/api';
import type { FrameApi } from '../../frame/api';
import { openFile } from './fileTabs';
import { revealInTree } from './reveal';

/** A path as the person reads it from the workspace folder. */
export function placeName(repo: string, path: string): string {
  if (repo === '.') return path || 'the workspace folder';
  return path ? `${repo}/${path}` : repo;
}

/** A link row's tooltip: where it leads, or why it is not followed. */
export function linkTitle(path: string, link: FileLink | undefined): string {
  if (!link) return `${path} (link)`;
  return 'why' in link ? link.why : `${path} → ${placeName(link.repo, link.path)}`;
}

/**
 * What opening a link does: its file opens under the link's own name, or as
 * the file of the repository that holds it where this one's reads end; its
 * folder is shown in the tree, never expanded in place, so links that go
 * round cannot either; and a link that is not followed says why.
 */
export function openLink(api: FrameApi, target: ReadTarget, path: string, link: FileLink | undefined, keep: boolean, say: (message: string) => void): void {
  const options = { preview: !keep };
  // A daemon that does not say where a link leads still follows one inside the scope, and the tab words its refusal.
  if (!link) openFile(api, target.repo, path, target.scope, options);
  else if ('why' in link) say(link.why);
  else if (link.to === 'directory') revealInTree(api, link.repo, link.path, target.scope);
  // The workspace folder holds every repository, so its own read of the link reaches them all.
  else if (link.repo === target.repo || target.repo === '.') openFile(api, target.repo, path, target.scope, options);
  else openFile(api, link.repo, link.path, target.scope, { ...options, via: placeName(target.repo, path) });
}
