import { DAEMON_ROUTES, type DaemonRouteId, type RouteSpec } from '@ordewell/core/plan-utils';

/**
 * What the iOS app asks of a computer, and no more (ADR-0090). The app's
 * native half holds this table as a file of its own
 * (`ios/OrdewellKit/.../Resources/session-routes.json`, which this package's
 * test keeps equal to it) and refuses the web view every other route: the
 * view names a route by id, and the app writes the request.
 */

/** The daemon contract the app was built for, and the oldest daemon it works with. */
export const PHONE_CONTRACT = 11;
export const OLDEST_DAEMON_CONTRACT = 11;

/** The native sessions list. */
const LIST_ROUTES = ['workspaces.list', 'sessions.list'] as const satisfies readonly DaemonRouteId[];

/**
 * The session screen: reading one session and acting in it. Not here: files,
 * the user's git, settings writes, sign-ins, other sessions, and anything
 * else that is the computer's own to do.
 */
const SESSION_ROUTES = [
  'sessions.get', 'sessions.load', 'sessions.open', 'sessions.taskLog', 'sessions.taskLogAttempt', 'sessions.uploadAttachment',
  'children.list', 'children.get', 'children.taskLog', 'children.taskLogAttempt', 'children.message', 'children.taskMessage',
  'children.checkpointApprove', 'children.checkpointReject',
  'plans.execute', 'plans.stopPlanning', 'plans.executeCommand', 'plans.answerEscalation', 'plans.taskCommands',
  'plans.mergeGate', 'plans.revertPreview', 'plans.taskDiff',
  'plans.isolationMerge', 'plans.isolationDiscard', 'plans.isolationCleanup', 'plans.isolationStash', 'plans.isolationRunWithout',
  'plans.checkpointApprove', 'plans.checkpointReject', 'plans.resolveConflict',
  'plans.converseMessage', 'plans.converseMessageNow', 'plans.queueMessage', 'plans.unqueueMessage', 'plans.cancelResend',
  'plans.compact', 'plans.retryCompact', 'approvals.decide',
  'settings.get', 'models.list', 'runners.list', 'skills.list', 'workspaces.isolationPreview',
] as const satisfies readonly DaemonRouteId[];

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
  screen: 'list' | 'session';
}

/** The table as the app's file holds it. */
export function phoneRouteTable(): { contract: number; since: number; routes: Record<string, PhoneRoute> } {
  const rows = (ids: readonly DaemonRouteId[], screen: PhoneRoute['screen']): [string, PhoneRoute][] => ids.map((id) => {
    const { method, path, query }: RouteSpec = DAEMON_ROUTES[id];
    const session = /^\/api\/(?:sessions|plans|approvals)\/:([A-Za-z]+)/.exec(path)?.[1];
    return [id, { method, path, ...(query ? { query } : {}), ...(session ? { session } : {}), screen }];
  });
  return { contract: PHONE_CONTRACT, since: OLDEST_DAEMON_CONTRACT, routes: Object.fromEntries([...rows(LIST_ROUTES, 'list'), ...rows(SESSION_ROUTES, 'session')]) };
}
