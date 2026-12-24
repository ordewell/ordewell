/**
 * What a phone-origin request may reach (ADR-0084). A phone has the full
 * control of a session minus a short computer-only list, and the list is the
 * rows of `DAEMON_ROUTES` marked so: a request no row names is refused like
 * one of them, so a route added later starts closed. The HTTP middleware and
 * the socket upgrade both ask here, as both ask `decideAdmission`; a request
 * not marked as a phone's (`isPhoneOrigin`) never reaches either.
 */

import { statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { globalDataDir, phoneAccessFor, phoneSettingsRefusal, realPathOf } from '@ordewell/core';

/** `ownDaemonOnly`: the folder is still to be judged, which only this daemon's own server does, so nothing may hand the request to another. */
export type PhoneDecision = { allow: true; ownDaemonOnly?: true } | { allow: false; status: 403; reason: string };

const ALLOW: PhoneDecision = { allow: true };

const refuse = (reason: string): PhoneDecision => ({ allow: false, status: 403, reason });

/**
 * The route's own decision for a phone. `body` is read only for a row marked
 * `by-key` (the settings update), and undefined when it could not be read.
 */
export function decidePhoneRoute(method: string, path: string, body?: unknown): PhoneDecision {
  const access = phoneAccessFor(method, path);
  if (access === 'allowed') return ALLOW;
  if (access === 'in-project') return { allow: true, ownDaemonOnly: true };
  if (access === 'by-key') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return refuse(`Refused: ${method} ${path} from a phone must carry a JSON object, which is checked key by key.`);
    }
    const reason = phoneSettingsRefusal(body as Record<string, unknown>);
    return reason ? refuse(reason) : ALLOW;
  }
  if (access === 'computer-only') return refuse(`Refused: ${method} ${path} can be done only from the computer, not from a phone.`);
  return refuse(`Refused: ${method} ${path} is not a route a phone may call.`);
}

/** The streams a phone follows a session by: its own, or a child plan's of it. The socket carries nothing from the client. */
const PHONE_SOCKET_PATH = /^\/ws\/session\/[^/]+(?:\/child\/[^/]+)?$/;

export function decidePhoneSocket(pathname: string, workspaces: readonly string[] = []): PhoneDecision {
  if (!PHONE_SOCKET_PATH.test(pathname)) return refuse(`Refused: ${pathname} is not a stream a phone may open.`);
  return decideWorkspaces(workspaces);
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

/**
 * Everything a phone's request is judged by: its route, then the folder it
 * names. `projects` are the folders a session may be started in, which this
 * daemon alone knows whole: without them a start is still to be judged.
 */
export function decidePhoneRequest({ method, path, workspaces, body }: PhoneRequest, projects?: () => readonly string[]): PhoneDecision {
  const route = decidePhoneRoute(method, path, body);
  if (!route.allow) return route;
  const named = body && typeof body === 'object' ? (body as { workspace?: unknown }).workspace : undefined;
  const all = typeof named === 'string' ? [...workspaces, named] : workspaces;
  const folders = decideWorkspaces(all);
  if (!folders.allow || !route.ownDaemonOnly) return folders;
  // The route takes the first name it is given, and the daemon's own folder for an empty one.
  if (all.length === 0 || all.includes('') || (named !== undefined && typeof named !== 'string')) return refuse('Refused: a phone must name the project a session starts in.');
  if (!projects) return route;
  // By its name exactly as listed: a link, another spelling or a folder inside one is not a project.
  const known = new Set(projects());
  return all.every((workspace) => known.has(workspace)) ? ALLOW : refuse('Refused: a phone may start a session only in a folder this computer already has sessions in.');
}

/** The folders of `listed` a phone may be offered: the rest it would be refused. */
export function offeredToPhone<T extends { path: string }>(listed: readonly T[]): T[] {
  return listed.filter(({ path }) => decideWorkspaces([path]).allow);
}

/**
 * Any folder is a workspace (ADR-0071), Ordewell's own among them, which holds
 * the computer's keys, the list of paired phones and the relay's address. The
 * file routes serve a workspace's files, so naming that folder would let a
 * phone's own request read or write what the routes marked computer-only
 * refuse it. A workspace above it needs no check: `.ordewell` is never served
 * from one (`allowedPath`). That rule reads the path inside the workspace alone,
 * so a workspace that is itself some project's `.ordewell` or `.git`, or lies in
 * one, is refused here: a phone could write a session's file through it, and so
 * make any folder a project (`knownProjects`).
 */
function decideWorkspaces(workspaces: readonly string[]): PhoneDecision {
  for (const workspace of workspaces) {
    if (workspace && !opensAsRead(workspace)) return refuse('Refused: a phone must name a workspace by its full path, with no ".." in it.');
    const named = resolve(workspace);
    const real = existing(named);
    if (real === undefined) return refuse('Refused: where that workspace really is cannot be read.');
    if (inOrdewellsFolder(real)) return refuse("Refused: Ordewell's own folder is not a workspace a phone may open.");
    if (inStateFolder(named) || inStateFolder(real)) return refuse("Refused: a project's .ordewell or .git folder is not a workspace a phone may open.");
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

/** In any case: macOS and Windows find `.git` under `.GIT` too. */
function inStateFolder(path: string): boolean {
  return path.split(/[\\/]/).some((part) => /^\.(git|ordewell)$/i.test(part));
}

function inOrdewellsFolder(real: string): boolean {
  const own = fileId(globalDataDir());
  if (own === undefined) return false;
  // By what each folder is and not what it is called: macOS names one folder two
  // ways with no link between them, and case and short names differ on others.
  for (let at = real; ; at = dirname(at)) {
    if (fileId(at) === own) return true;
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
