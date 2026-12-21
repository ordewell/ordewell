import type { DaemonRouteParams } from './daemonTransport';

// Read by every surface that draws the catalog as it fills in, so it lives in core.
export { CATALOG_POLL_MS, followPendingModels } from '@ordewell/core/plan-utils';

/**
 * The catalog read this window makes: `partial` so one slow runner cannot hold
 * it past the window's own bound, `refresh` only for the user's own Refresh,
 * and the open session, whose own planner model it answers with (ADR-0085).
 */
export function modelsQuery(workspace: string, refresh = false, sessionId?: string): DaemonRouteParams {
  return { workspace, partial: '1', ...(refresh ? { refresh: '1' } : {}), ...(sessionId ? { sessionId } : {}) };
}
