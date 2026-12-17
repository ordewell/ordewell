import { Hono } from 'hono';
import type { OkResponse, RunnersResponse } from '@ordewell/core';
import { OrchestratorPool } from '../pool/orchestratorPool';
import { failure, jsonObject, refuse } from './errors';
import { PARTIAL_CATALOG_MS } from './models';

/**
 * How long a `partial=1` list waits for the agents' probes: as long as a
 * partial catalog does, well inside the desktop's 20 s bound on detection and
 * its proxy's 30 s, so a slow machine is shown what is known rather than
 * "Couldn't detect coding agents".
 */
export const PARTIAL_RUNNERS_MS = PARTIAL_CATALOG_MS;

export function runnersRoute(pool: OrchestratorPool) {
  const router = new Hono();

  router.get('/', async (c) => {
    // getRunnerList re-probes the host first (unless `cached=1`), so the
    // state read after it reflects the fresh answer rather than the stale default. A workspace's
    // own `.envrc` can choose the account, so the probe and the planner's
    // model are judged for the one that will plan rather than the daemon's cwd.
    try {
      const workspace = c.req.query('workspace');
      // `recheck=<runner>` is the user's recovery for that runner's sign-in
      // (a finished login, an explicit recheck), never a periodic list (ADR-0052).
      const recheck = c.req.query('recheck')?.split(',').filter(Boolean);
      // `cached=1`: a surface reading again on its own takes what the probes hold.
      const cached = c.req.query('cached') === '1';
      // `partial=1`: a surface that gives up on its read is answered within it, naming the runners still asked.
      const partial = c.req.query('partial') === '1';
      // `sessionId`: `enabled` is that held session's own list, else the default (ADR-0086).
      const sessionId = c.req.query('sessionId') || undefined;
      const list: RunnersResponse = await pool.getRunnerList(workspace, {
        ...(recheck?.length ? { recheck } : {}),
        ...(cached ? { cached } : {}),
        ...(partial ? { withinMs: PARTIAL_RUNNERS_MS } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      return c.json(list);
    } catch (err) {
      return failure(c, err, 'list runners');
    }
  });

  router.put('/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const { enabled, sessionId } = await jsonObject<{ enabled?: unknown; sessionId?: unknown }>(c);
      // A missing value is not `false`: before this, `{}` disabled the runner
      // while answering 200.
      if (typeof enabled !== 'boolean') return refuse(c, 400, 'enabled must be true or false');
      if (sessionId !== undefined && typeof sessionId !== 'string') return refuse(c, 400, 'sessionId must be a string');
      // Switching on is a new pick, judged for the caller's workspace (ADR-0052).
      // A held session's own list changes and the default follows; otherwise the default alone (ADR-0086).
      await pool.enableRunner(id, enabled, c.req.query('workspace') || undefined, sessionId || undefined);
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'runner toggle', { fallback: 400 });
    }
  });

  // A switch-on a surface holds for a session the daemon does not hold yet
  // (ADR-0086), judged as the toggle above judges one: that runner alone is
  // asked, so another agent's slow probe never holds the answer up.
  router.get('/:id/pick', async (c) => {
    try {
      await pool.refuseBlockedRunner(c.req.param('id'), c.req.query('workspace') || undefined, { held: true });
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'judge a runner pick');
    }
  });

  return router;
}
