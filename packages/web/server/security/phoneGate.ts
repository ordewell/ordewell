/**
 * What a phone-origin request may reach (ADR-0084, ADR-0088). A phone has the
 * full control of a session minus a short computer-only list, and works in no
 * folder but this computer's projects. The rows of `DAEMON_ROUTES` say which
 * holds for each route: a request no row names is refused like a
 * computer-only one, so a route added later starts closed. The HTTP
 * middleware, the socket upgrade and the relay link all ask here; a request
 * not marked as a phone's (`isPhoneOrigin`) never reaches it.
 */

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { globalDataDir, phoneAccessFor, phoneSettingsRefusal, realPathOf, type PhoneAccess } from '@ordewell/core';

/** `ownDaemonOnly`: only the daemon the phone reached may do it, so nothing hands the request to another, which would take the phone for a local client. */
export type PhoneDecision = { allow: true; ownDaemonOnly?: true } | { allow: false; status: 403; reason: string };

/** Whether this computer has sessions in a folder, by its name exactly as it lists it (`OrchestratorPool.isProject`). */
export type IsProject = (folder: string) => boolean;

const ALLOW: PhoneDecision = { allow: true };

const refuse = (reason: string): PhoneDecision => ({ allow: false, status: 403, reason });

/** The streams a phone follows a session by: its own, or a child plan's of it. The socket carries nothing from the client. */
const PHONE_SOCKET_PATH = /^\/ws\/session\/[^/]+(?:\/child\/[^/]+)?$/;

export function decidePhoneSocket(pathname: string, workspaces: readonly string[], isProject: IsProject): PhoneDecision {
  if (!PHONE_SOCKET_PATH.test(pathname)) return refuse(`Refused: ${pathname} is not a stream a phone may open.`);
  if (workspaces.length === 0) return UNNAMED;
  return decideFolders(workspaces, 'in-project', isProject);
}

export interface PhoneRequest {
  method: string;
  /** The path alone, as the router reads it. */
  path: string;
  /** Every `workspace` its query names. */
  workspaces: readonly string[];
  /** Its JSON body, parsed; undefined for none, or one that does not parse. */
  body?: unknown;
}

/** Everything a phone's request is judged by: its route, what a settings update carries, and every folder it names. */
export function decidePhoneRequest({ method, path, workspaces, body }: PhoneRequest, isProject: IsProject): PhoneDecision {
  const access = phoneAccessFor(method, path);
  if (access === undefined) return refuse(`Refused: ${method} ${path} is not a route a phone may call.`);
  if (access === 'computer-only') return refuse(`Refused: ${method} ${path} can be done only from the computer, not from a phone.`);
  if (access === 'no-folder') return ALLOW;
  if (access === 'by-key') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return refuse(`Refused: ${method} ${path} from a phone must carry a JSON object, which is checked key by key.`);
    }
    const reason = phoneSettingsRefusal(body as Record<string, unknown>);
    if (reason) return refuse(reason);
  }
  const inBody = body && typeof body === 'object' ? (body as { workspace?: unknown }).workspace : undefined;
  if (inBody !== undefined && typeof inBody !== 'string') return UNNAMED;
  // The daemon takes its own folder where the route finds none in the place it reads.
  const written = access === 'project-files' && method !== 'GET';
  const named = access === 'by-key'
    || (written ? inBody !== undefined : workspaces.length > 0 || (access === 'new-session' && inBody !== undefined));
  if (!named) return UNNAMED;
  const folders = decideFolders(inBody === undefined ? workspaces : [...workspaces, inBody], access, isProject);
  return folders.allow && access === 'new-session' ? { allow: true, ownDaemonOnly: true } : folders;
}

/** The projects of `listed` a phone may be offered to follow sessions in, or to start one in: it would be refused the rest. */
export function offeredToPhone<T extends { path: string }>(listed: readonly T[], access: 'in-project' | 'new-session'): T[] {
  return listed.filter(({ path }) => decideFolders([path], access, () => true).allow);
}

const UNNAMED = refuse('Refused: a phone must name the project it works in.');

/**
 * Any folder is a workspace for the computer's own user (ADR-0071), and a
 * phone's is only one the user already works in. A project is not enough by
 * itself: Ordewell's own folder holds the computer's keys, the list of paired
 * phones and the relay's address, and a project's `.ordewell` its sessions,
 * whose files the paths a route refuses inside a workspace do not cover once
 * the workspace is that folder (`allowedPath`).
 */
function decideFolders(names: readonly string[], access: PhoneAccess, isProject: IsProject): PhoneDecision {
  for (const name of names) {
    // By its name exactly as listed, and first: a link, another spelling or a folder inside one is not a project, and no answer tells what else is on the disk.
    if (!name || !isProject(name)) return refuse('Refused: a phone may work only in a folder this computer already has sessions in. If there is one here, open it on the computer, then try again.');
    if (!opensAsRead(name)) return refuse('Refused: a phone must name a workspace by its full path, with no ".." in it.');
    const named = resolve(name);
    const real = existing(named);
    if (real === undefined) return refuse('Refused: where that workspace really is cannot be read.');
    if (inside(real, globalDataDir())) return refuse("Refused: Ordewell's own folder is not a workspace a phone may open.");
    if ([named, real].some((path) => inStateFolder(path, access))) return refuse("Refused: a project's .ordewell or .git folder is not a workspace a phone may open.");
    if (access === 'project-files' && holdsPrivateFiles(real)) return refuse('Refused: files and git in the home folder can be reached only from the computer, not from a phone.');
  }
  return ALLOW;
}

/**
 * Whether the text of a name says which folder it opens. The daemon hands it on
 * as it is, and the system follows a link before it goes up from it, where
 * `resolve` takes `link/..` for the folder the link is in. A name that is not
 * absolute is another folder in each daemon.
 */
function opensAsRead(workspace: string): boolean {
  return isAbsolute(workspace) && !workspace.split(/[\\/]/).includes('..');
}

/**
 * In any case: macOS and Windows find `.git` under `.GIT` too. A run's worktree
 * (`.ordewell/worktrees/<run>/<task>`) is a checkout with sessions of its own,
 * which a phone may follow; it begins none there, since the run owns the folder.
 */
function inStateFolder(path: string, access: PhoneAccess): boolean {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const inWorktree = (i: number) => access !== 'new-session' && parts[i + 1] === 'worktrees' && i + 3 < parts.length;
  return parts.some((part, i) => /^\.git$/i.test(part) || (/^\.ordewell$/i.test(part) && !inWorktree(i)));
}

/**
 * Whether the files or the git of a project reach where programs keep keys and
 * sign-ins: the home folder, a folder above it, one of its dot folders, the
 * systems' own `Library` and `AppData`, a repository that has the home folder
 * in it, or where a link has put Ordewell's own folder. Its sessions stay open to a phone, whose runs ask as they do
 * from anywhere.
 */
function holdsPrivateFiles(real: string): boolean {
  const home = existing(homedir()) ?? homedir();
  const homeId = fileId(home);
  let repository: string | undefined;
  for (let at = real; ; at = dirname(at)) {
    if (repository === undefined && existsSync(join(at, '.git'))) repository = at;
    if (homeId !== undefined && fileId(dirname(at)) === homeId && /^(\..*|library|appdata)$/i.test(basename(at))) return true;
    if (dirname(at) === at) break;
  }
  const own = existing(globalDataDir());
  return inside(home, real) || (own !== undefined && inside(own, real)) || (repository !== undefined && inside(home, repository));
}

/** Whether `path` is `folder` or in it, by what each is and not what it is called: macOS names one folder two ways with no link between them, and case and short names differ on others. */
function inside(path: string, folder: string): boolean {
  const id = fileId(folder);
  if (id === undefined) return false;
  for (let at = path; ; at = dirname(at)) {
    if (fileId(at) === id) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The real path of `path`, or of the nearest folder above it that is there.
 * Undefined when what is there gives none, as macOS's `/.vol/<dev>/<inode>`
 * names do: the folders above such a name say nothing of the one it opens.
 */
function existing(path: string): string | undefined {
  for (let at = path; ; at = dirname(at)) {
    try {
      return realPathOf(at);
    } catch {
      if (fileId(at) !== undefined) return undefined;
      if (dirname(at) === at) return at;
    }
  }
}

function fileId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}
