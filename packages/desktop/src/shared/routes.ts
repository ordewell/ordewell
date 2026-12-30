/**
 * The only daemon requests the renderer can cause. It names a route id from
 * this table with its parameters; main builds the method, path and query from
 * the row and adds the bearer itself (ADR-0063 H4). A URL, a header or a method
 * never crosses the bridge, so a compromised renderer can reach these routes
 * and nothing else the daemon serves.
 *
 * Pure: no Electron, no Node. The renderer imports the ids for its types.
 */

import { DAEMON_ROUTES, type DaemonRouteId, type HttpMethod, type RouteSpec } from '@ordewell/core/plan-utils';

export type { HttpMethod };

// Picked by id rather than taken whole: a route the daemon adds stays out of
// the renderer's reach until a view needs it and it is named here.
const RENDERER_ROUTES = [
  'server.info',

  'workspaces.list',
  'workspaces.isolationPreview',
  // The Left over sidebar: what earlier runs left that waits for the user, and their Merge, Discard and Remove of it.
  'workspaces.leftovers',
  'workspaces.leftoverMerge',
  'workspaces.leftoverDiscard',
  'workspaces.leftoverRemove',

  'sessions.list',
  'sessions.last',
  'sessions.get',
  'sessions.load',
  'sessions.close',
  'sessions.delete',
  'sessions.taskLog',
  'sessions.taskLogAttempt',
  // The connected machines list's Disconnect (ADR-0084 M9).
  'sessions.disconnect',
  // The Sessions sidebar's pins, the workspace's one list every surface shares, and its row opens.
  'sessions.pins',
  'sessions.pin',
  'sessions.unpin',
  'sessions.migratePins',
  'sessions.open',
  // The composer's files, each kept in the session before the message naming it, one read back, and Remove attachments.
  'sessions.uploadAttachment',
  'sessions.attachment',
  'sessions.removeAttachments',

  'children.list',
  'children.get',
  'children.taskLog',
  'children.taskLogAttempt',
  'children.message',
  'children.taskMessage',
  // A person's answer to a question held by a task in a child plan, on that plan's own task.
  'children.checkpointApprove',
  'children.checkpointReject',
  // A person's stop of one task of a child plan, which takes along the plans below it.
  'children.taskStop',
  // Every plan below the root, a page at a time.
  'children.tree',

  'plans.generate',
  'plans.execute',
  // The restored banner's Resume run (ADR-0081): land what is owed, continue what a restart cut, start the rest.
  'plans.resumeRun',
  'plans.stop',
  'plans.stopPlanning',
  'plans.executeCommand',
  'plans.escalations',
  'plans.answerEscalation',
  'plans.taskCommands',
  'plans.mergeGate',
  'plans.revertPreview',
  'plans.isolationDiff',
  'plans.taskDiff',
  'plans.mergePreflight',
  'plans.isolationMerge',
  'plans.isolationDiscard',
  'plans.isolationCleanup',
  'plans.isolationStash',
  'plans.isolationFromLastCommit',
  'plans.isolationRunWithout',
  'plans.checkpointApprove',
  'plans.checkpointReject',
  'plans.resolveConflict',
  'plans.addTask',
  'plans.cardEdit',
  'plans.updateTask',
  'plans.deleteTask',
  'plans.approveReview',
  'plans.converseStart',
  'plans.converseMessage',
  'plans.converseMessageNow',
  'plans.queueMessage',
  'plans.unqueueMessage',
  'plans.cancelResend',
  'plans.fork',
  'plans.rewindTargets',
  'plans.rewind',
  'plans.compact',
  'plans.retryCompact',
  'plans.prd',

  'approvals.list',
  'approvals.decide',

  'models.list',

  'runners.list',
  'runners.setEnabled',
  'runners.judgePick',
  'skills.list',
  // Settings' runner accounts (ADR-0082). Their login is not here: the login terminal applies the account's folder itself.
  'accounts.list',
  'accounts.add',
  'accounts.rename',
  'accounts.remove',

  // Settings' Phones (ADR-0088): the window's own machine's, so a window on another one lists and pairs that one's.
  'phones.list',
  'phones.pair',
  'phones.typedCode',
  'phones.endInvite',
  'phones.remove',
  'phones.setRemote',

  'files.tree',
  'files.content',
  'files.find',
  'files.save',

  'git.repos',
  'git.status',
  // Read by main, to find the worktree a task's terminal opens in.
  'git.branches',
  'git.diff',
  // Merge all's preflight sets the user's overlapping files aside and offers them back (ADR-0062 G8).
  'git.stash',
  'git.stashPop',
  // The Git view (ADR-0062): history to draw, and the actions on the user's checkout of one repository.
  'git.log',
  'git.show',
  'git.branch',
  'git.switch',
  'git.branchDelete',
  'git.stashDrop',
  'git.fetch',
  'git.pull',
  'git.push',
  // The user's own actions on their checkout (ADR-0062 G1-G5): the Changes activity's checkout group.
  'git.stage',
  'git.unstage',
  'git.commit',
  'git.discard',

  'settings.get',
  'settings.update',
  'settings.subplannerNote',
  'settings.trailerNote',
  'settings.containers',
  'settings.updateContainers',
] as const satisfies readonly DaemonRouteId[];

// Each row is core's own (`DAEMON_ROUTES`), which the daemon's routers are
// checked against, so the path, query and flags here cannot drift from theirs.
export const ROUTES = Object.fromEntries(RENDERER_ROUTES.map((id) => [id, DAEMON_ROUTES[id]])) as {
  readonly [Id in (typeof RENDERER_ROUTES)[number]]: (typeof DAEMON_ROUTES)[Id];
};

export type RouteId = keyof typeof ROUTES;

export type RouteParams = Readonly<Record<string, string>>;

/** What main sends: never anything the renderer wrote verbatim but the encoded segments, query values and JSON body. */
export interface DaemonRequest {
  method: HttpMethod;
  /** Path and query, already encoded. */
  path: string;
  /** JSON text; absent when the call carried no body. */
  body?: string;
  /** A planner turn, which main waits on with no idle bound. */
  turn?: true;
  /** May be made again after a lost connection, though it is no `GET`. */
  repeatable?: true;
}

export type BuildResult = { ok: true; request: DaemonRequest } | { ok: false; error: string };

export function isRouteId(value: unknown): value is RouteId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ROUTES, value);
}

/**
 * One path segment, or the reason it is not one. Encoding alone would turn a
 * `/` into `%2F`, but `.` and `..` survive it and a router may still resolve
 * them, so they are refused outright, with the empty segment that would fold
 * two path components into one.
 */
export function segmentError(value: unknown): string | undefined {
  if (typeof value !== 'string') return 'is not a string';
  if (value === '' || value === '.' || value === '..') return 'is not a path segment';
  if (/[/\\]/.test(value)) return 'is not a single path segment';
  // A control character has no business in an id, and some servers split on one.
  if ([...value].some((ch) => { const code = ch.charCodeAt(0); return code < 0x20 || code === 0x7f; })) return 'has a control character';
  return undefined;
}

/** Turn a route id, its params and an optional body into a request, or refuse it. */
export function buildRequest(routeId: unknown, params: unknown, body?: unknown): BuildResult {
  if (!isRouteId(routeId)) return { ok: false, error: `unknown route ${JSON.stringify(routeId)}` };
  const spec: RouteSpec = ROUTES[routeId];
  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    return { ok: false, error: `${routeId}: params must be an object` };
  }
  const given = new Map(Object.entries((params ?? {}) as Record<string, unknown>));

  const pathNames = new Set<string>();
  let failure: string | undefined;
  const path = spec.path.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    pathNames.add(name);
    const value = given.get(name);
    const problem = value === undefined ? 'is missing' : segmentError(value);
    if (problem) failure ??= `${routeId}: ${name} ${problem}`;
    return encodeURIComponent(String(value ?? ''));
  });
  if (failure) return { ok: false, error: failure };

  const allowedQuery = new Set<string>(spec.query ?? []);
  const query = new URLSearchParams();
  for (const [name, value] of given) {
    if (pathNames.has(name)) continue;
    if (!allowedQuery.has(name)) return { ok: false, error: `${routeId}: unknown param ${name}` };
    if (value === undefined) continue;
    if (typeof value !== 'string') return { ok: false, error: `${routeId}: ${name} is not a string` };
    query.set(name, value);
  }
  const search = query.toString();

  if (body !== undefined && spec.method === 'GET') return { ok: false, error: `${routeId}: a GET carries no body` };
  let text: string | undefined;
  if (body !== undefined) {
    try {
      text = JSON.stringify(body);
    } catch {
      return { ok: false, error: `${routeId}: the body is not JSON` };
    }
  }

  return {
    ok: true,
    request: {
      method: spec.method,
      path: search ? `${path}?${search}` : path,
      ...(text !== undefined ? { body: text } : {}),
      ...(spec.turn ? { turn: true } : {}),
      ...(spec.repeatable ? { repeatable: true } : {}),
    },
  };
}

/**
 * The session a call belongs to when its live host must answer it: read from
 * the route's own path param, or, for a row that names the session whose
 * planner it answers for (ADR-0085), from its `sessionId` in the query or body.
 */
export function liveSessionOf(routeId: unknown, params: unknown, body?: unknown): string | undefined {
  if (!isRouteId(routeId)) return undefined;
  const spec: RouteSpec = ROUTES[routeId];
  const source = spec.live ? params : spec.sessionIn === 'query' ? params : spec.sessionIn === 'body' ? body : undefined;
  if (typeof source !== 'object' || source === null) return undefined;
  const value: unknown = Reflect.get(source, spec.live ?? 'sessionId');
  return typeof value === 'string' ? value : undefined;
}

/** What a `settings.update` body saves for the session it names (ADR-0085): its planner pick and its run settings. */
const SESSION_FIELDS = ['sessionId', 'orchestratorModel', 'plannerThinkingEffort', 'run'];
const SESSION_ENV = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'];

/**
 * The machine's part of a `settings.update` body, naming no session: keys,
 * endpoints, Parallel tasks and the other settings every session on the
 * machine shares. Undefined for another route, or a body with none. A write
 * in a session another daemon holds goes there whole, and this part goes to
 * the window's own daemon as well, which reads the saved keys only when it
 * starts and keeps Parallel tasks in its environment alone.
 */
export function machineSettingsOf(routeId: unknown, body: unknown): Record<string, unknown> | undefined {
  if (routeId !== 'settings.update' || typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const rest: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const key of SESSION_FIELDS) delete rest[key];
  const env = rest.env;
  if (typeof env === 'object' && env !== null && !Array.isArray(env)) {
    const machine: Record<string, unknown> = { ...(env as Record<string, unknown>) };
    for (const key of SESSION_ENV) delete machine[key];
    if (Object.keys(machine).length > 0) rest.env = machine;
    else delete rest.env;
  }
  return Object.keys(rest).some((key) => key !== 'workspace' && key !== 'inherited') ? rest : undefined;
}

/**
 * `params` naming the window's workspace on a live row that lists one and was
 * given none. The daemon keeps one session per id and refuses one another
 * project holds, which it can only tell from a call that says whose it means.
 */
export function namingWorkspace(routeId: unknown, params: unknown, workspace: string | undefined): unknown {
  if (workspace === undefined || !isRouteId(routeId) || !ROUTES[routeId].live || liveSessionOf(routeId, params) === undefined) return params;
  const spec: RouteSpec = ROUTES[routeId as RouteId];
  if (!spec.query?.includes('workspace') || Reflect.get(params as object, 'workspace') !== undefined) return params;
  return { ...(params as object), workspace };
}

/** A socket's query: named with its workspace, it hears only that project's session of the id. */
const streamQuery = (workspace: string | undefined): string => (workspace === undefined ? '' : `?workspace=${encodeURIComponent(workspace)}`);

/** The session socket's path, its id checked as one segment like any route's. */
export function sessionStreamPath(sessionId: unknown, workspace?: string): BuildResult {
  const problem = segmentError(sessionId);
  if (problem) return { ok: false, error: `sessionId ${problem}` };
  return { ok: true, request: { method: 'GET', path: `/ws/session/${encodeURIComponent(sessionId as string)}${streamQuery(workspace)}` } };
}

export function childStreamPath(rootId: unknown, childId: unknown, workspace?: string): BuildResult {
  const rootProblem = segmentError(rootId);
  if (rootProblem) return { ok: false, error: `rootId ${rootProblem}` };
  const childProblem = segmentError(childId);
  if (childProblem) return { ok: false, error: `childId ${childProblem}` };
  return {
    ok: true,
    request: {
      method: 'GET',
      path: `/ws/session/${encodeURIComponent(rootId as string)}/child/${encodeURIComponent(childId as string)}${streamQuery(workspace)}`,
    },
  };
}
