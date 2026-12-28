import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  AlreadyExecutingError,
  AttachmentError,
  ConversationBusyError,
  ConversationEditError,
  NoPlanError,
  PlanEditError,
  PlannerNotReadyError,
  RunnerSignedOutError,
  PlannerTurnDiscardedError,
  PlannerTurnStoppedError,
  RunnerNotReadyError,
  RunnerAccountError,
  SessionHeldError,
  SessionNotFoundError,
  TaskControlError,
  TelemetryInputError,
  UserGitError,
  WorkspaceNotFoundError,
  WorkspaceReadError,
  type DaemonErrorCode,
  type ErrorBody,
} from '@ordewell/core';
import { SessionExistsError, SessionOpenElsewhereError } from '../pool/orchestratorPool';

interface Classified {
  status: ContentfulStatusCode;
  code: DaemonErrorCode;
}

/** A request body that is missing, not JSON, or not an object: the request's fault, never a fault of the daemon. */
export class InvalidBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBodyError';
  }
}

/** An id the tree does not hold, whatever else it might name. */
export class ChildNotFoundError extends Error {
  constructor() {
    super('This tree has no such child plan.');
    this.name = 'ChildNotFoundError';
  }
}

/**
 * The body of a route that needs one object. Every route that read
 * `c.req.json()` directly turned a client's typo into a 500 with the parser's
 * message and a logged stack, while its neighbours answered 400.
 */
export async function jsonObject<T extends object = Record<string, unknown>>(c: Context): Promise<T> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw new InvalidBodyError('The request body must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidBodyError('The request body must be a JSON object.');
  }
  return parsed as T;
}

/**
 * The one table from a thrown class to a status and a stable code. A refusal is
 * the request being wrong (400) or arriving at a bad moment (409), a missing
 * session is 404, and only what falls through is a fault — collapsing these
 * into 404/500 gave the TUI and VS Code nothing to show but "Internal error",
 * which reads as the edit having silently done nothing.
 *
 * Order matters: `ConversationBusyError` extends `ConversationEditError`.
 */
function classify(err: unknown): Classified | undefined {
  if (err instanceof InvalidBodyError) return { status: 400, code: 'refused' };
  // An attachment refused for what it is: a type not taken is 415, one over its cap 413, the rest 400.
  if (err instanceof AttachmentError) {
    return { status: err.code === 'attachment_type' ? 415 : err.code === 'attachment_too_large' ? 413 : 400, code: err.code };
  }
  if (err instanceof SessionNotFoundError) return { status: 404, code: 'session_not_found' };
  if (err instanceof ChildNotFoundError) return { status: 404, code: 'child_not_found' };
  // 409: the session exists; another host has it open right now (ADR-0049).
  if (err instanceof SessionHeldError) return { status: 409, code: 'session_held' };
  // 409: this workspace's session exists; the id is taken here by another workspace's, open now.
  if (err instanceof SessionOpenElsewhereError) return { status: 409, code: 'refused' };
  // 409: the id names a saved session, which is continued, never planned anew.
  if (err instanceof SessionExistsError) return { status: 409, code: 'session_exists' };
  // A runner account request (ADR-0082): a missing account is 404, one that clashes with another 409.
  if (err instanceof RunnerAccountError) return { status: err.status, code: err.status === 404 ? 'account_not_found' : 'refused' };
  if (err instanceof NoPlanError) return { status: 400, code: 'no_plan' };
  if (err instanceof AlreadyExecutingError) return { status: 409, code: 'already_executing' };
  if (err instanceof WorkspaceNotFoundError) return { status: 400, code: 'workspace_not_found' };
  // 409: the request is fine; the machine is not set up to serve it yet.
  if (err instanceof PlannerNotReadyError) return { status: 409, code: 'planner_not_ready' };
  // 409: the pick is fine; the runner is not ready to take it (ADR-0052).
  if (err instanceof RunnerNotReadyError) return { status: 409, code: 'runner_not_ready' };
  // 409 too: the agent's own answer that its user is signed out, which the user's sign-in ends (ADR-0052).
  if (err instanceof RunnerSignedOutError) return { status: 409, code: 'runner_signed_out' };
  // 409, not 5xx: the turn ending is what the user asked for (or a plan they
  // dropped), and a 5xx would log a stack for every Stop.
  if (err instanceof PlannerTurnStoppedError) return { status: 409, code: 'planner_turn_stopped' };
  if (err instanceof PlannerTurnDiscardedError) return { status: 409, code: 'planner_turn_discarded' };
  if (err instanceof ConversationBusyError) return { status: 409, code: 'conversation_busy' };
  // A user read (ADR-0064): a scope that no longer exists is gone (410), never
  // answered from another; a path outside the scope is forbidden, not missing.
  if (err instanceof WorkspaceReadError) {
    if (err.code === 'gone') return { status: 410, code: 'gone' };
    if (err.code === 'path_refused') return { status: 403, code: 'path_refused' };
    if (err.code === 'path_not_found') return { status: 404, code: 'path_not_found' };
    return { status: 400, code: 'refused' };
  }
  // A user git action (ADR-0062): what changed under the person, or a run
  // holding the branch, is a bad moment (409); git's own refusal (a hook, a
  // rejected push) is the person's repository answering, not a daemon fault.
  if (err instanceof UserGitError) {
    if (err.code === 'landing_branch_held' || err.code === 'confirm_stale' || err.code === 'stale') return { status: 409, code: err.code };
    return { status: 400, code: err.code };
  }
  if (err instanceof ConversationEditError || err instanceof PlanEditError || err instanceof TaskControlError || err instanceof TelemetryInputError) {
    return { status: 400, code: 'refused' };
  }
  return undefined;
}

/** A refusal the route itself decided on, in the body shape every client reads. */
export function refuse(c: Context, status: ContentfulStatusCode, message: string, code?: DaemonErrorCode) {
  const body: ErrorBody = code ? { error: message, code } : { error: message };
  return c.json(body, status);
}

/**
 * A JSON error response from a thrown call. What `classify` does not know is a
 * fault and takes the route's `fallback` status; only a 5xx is logged, since a
 * refusal is the request being wrong and travels to the client as-is.
 */
export function failure(
  c: Context,
  err: unknown,
  label: string,
  { fallback = 500, message = 'Internal error' }: { fallback?: ContentfulStatusCode; message?: string } = {},
) {
  const classified = classify(err);
  const status = classified?.status ?? fallback;
  // Log before returning: the message alone travels to the client, so an
  // unexpected throw (a research tool crashing the whole turn, say) left no
  // stack anywhere — server.log showed nothing and the CLI showed one line.
  if (status >= 500) console.error(`[web] ${label} failed:`, err);
  const body: ErrorBody = {
    error: (err instanceof Error && err.message) || message,
    ...(classified ? { code: classified.code } : {}),
    ...(err instanceof PlannerNotReadyError ? { plannerNotReady: err.reason } : {}),
    ...(err instanceof RunnerNotReadyError ? { runnerNotReady: { runner: err.runner, readiness: err.readiness } } : {}),
    ...(err instanceof RunnerSignedOutError ? { signIn: err.signIn } : {}),
    ...(err instanceof SessionHeldError ? { sessionHeld: err.held } : {}),
    ...(err instanceof WorkspaceReadError && err.link ? { link: err.link } : {}),
    ...(err instanceof UserGitError && err.detail.held ? { landingBranchHeld: err.detail.held } : {}),
    ...(err instanceof UserGitError && err.detail.difference ? { confirmStale: err.detail.difference } : {}),
  };
  return c.json(body, status);
}
