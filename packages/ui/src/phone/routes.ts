import { DAEMON_ROUTES, type DaemonRouteId, type RouteSpec } from '@ordewell/core/plan-utils';

/**
 * What the iOS app asks of a computer, and no more (ADR-0090). The app's
 * native half holds this table as a file of its own
 * (`ios/OrdewellKit/.../Resources/session-routes.json`, which this package's
 * test keeps equal to it) and refuses the web view every other route: the
 * view names a route by id, and the app writes the request.
 */

/** The daemon contract the app was built for, and the oldest daemon it works with. */
export const PHONE_CONTRACT = 13;
export const OLDEST_DAEMON_CONTRACT = 13;

/** The app's own calls, which its web view cannot make: the sessions list, where a new session may start, and the phone's push credential. */
const LIST_ROUTES = ['workspaces.list', 'workspaces.projects', 'sessions.list', 'phones.push', 'phones.setPush', 'phones.dropPush'] as const satisfies readonly DaemonRouteId[];

/**
 * The session screen: starting one session, reading it, acting in it and
 * changing its planner, runners and run settings. Not here: files, the user's
 * git, sign-ins, other sessions, and anything else that is the computer's own
 * to do.
 */
const SESSION_ROUTES = [
  'sessions.get', 'sessions.load', 'sessions.open', 'sessions.taskLog', 'sessions.taskLogAttempt', 'sessions.uploadAttachment', 'sessions.removeAttachments',
  'children.list', 'children.get', 'children.taskLog', 'children.taskLogAttempt', 'children.message', 'children.taskMessage',
  'children.checkpointApprove', 'children.checkpointReject', 'children.tree', 'children.taskStop', 'children.taskDiff',
  'plans.converseStart', 'plans.cardEdit', 'plans.execute', 'plans.stopPlanning', 'plans.executeCommand', 'plans.answerEscalation', 'plans.taskCommands', 'plans.taskMessage',
  'plans.mergeGate', 'plans.revertPreview', 'plans.taskDiff',
  'plans.isolationMerge', 'plans.isolationDiscard', 'plans.isolationCleanup', 'plans.isolationStash', 'plans.isolationFromLastCommit', 'plans.isolationRunWithout',
  'plans.checkpointApprove', 'plans.checkpointReject', 'plans.resolveConflict',
  'plans.converseMessage', 'plans.converseMessageNow', 'plans.queueMessage', 'plans.unqueueMessage', 'plans.cancelResend',
  'plans.compact', 'plans.retryCompact', 'approvals.decide',
  'settings.get', 'settings.update', 'settings.subplannerNote', 'settings.trailerNote', 'models.list', 'runners.list', 'runners.setEnabled', 'runners.judgePick', 'skills.list', 'workspaces.isolationPreview',
] as const satisfies readonly DaemonRouteId[];

/** The app's own calls about the session on screen, held to it as the page's are: the page asks for a file to be shown, and is never given one. */
const APP_ROUTES = ['sessions.attachment'] as const satisfies readonly DaemonRouteId[];

export type SessionRouteId = (typeof SESSION_ROUTES)[number];

const SESSION_ROUTE_IDS: ReadonlySet<string> = new Set(SESSION_ROUTES);

export function isSessionRoute(id: string): id is SessionRouteId {
  return SESSION_ROUTE_IDS.has(id);
}

interface PhoneRoute {
  method: string;
  path: string;
  query?: readonly string[];
  /** Which of its path's names is the session's id, that the app holds to the session on screen. */
  session?: string;
  /** Its body must name the session: without it the change would be the computer's default. */
  sessionInBody?: true;
  screen: 'list' | 'session' | 'app';
}

/** The table as the app's file holds it. */
export function phoneRouteTable(): { contract: number; since: number; routes: Record<string, PhoneRoute> } {
  const rows = (ids: readonly DaemonRouteId[], screen: PhoneRoute['screen']): [string, PhoneRoute][] => ids.map((id) => {
    const { method, path, query, sessionIn }: RouteSpec = DAEMON_ROUTES[id];
    const session = /^\/api\/(?:sessions|plans|approvals)\/:([A-Za-z]+)/.exec(path)?.[1];
    return [id, { method, path, ...(query ? { query } : {}), ...(session ? { session } : {}), ...(sessionIn === 'body' ? { sessionInBody: true as const } : {}), screen }];
  });
  return { contract: PHONE_CONTRACT, since: OLDEST_DAEMON_CONTRACT, routes: Object.fromEntries([...rows(LIST_ROUTES, 'list'), ...rows(SESSION_ROUTES, 'session'), ...rows(APP_ROUTES, 'app')]) };
}
