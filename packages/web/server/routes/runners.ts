import { Hono } from 'hono';
import type { OkResponse, RunnersResponse } from '@ordewell/core';
import { OrchestratorPool } from '../pool/orchestratorPool';
import { failure, jsonObject, refuse } from './errors';

export function runnersRoute(pool: OrchestratorPool) {
  const router = new Hono();

  router.get('/', async (c) => {
    // getInstalledRunners re-probes the host first (unless `cached=1`), so the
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
      const options = { ...(recheck?.length ? { recheck } : {}), ...(cached ? { cached } : {}) };
      const runners = await pool.getInstalledRunners(workspace, ...(Object.keys(options).length ? [options] : []));
      await pool.discoverPlannerCatalogs(undefined, workspace);
      const state = pool.getRunnerState(workspace);
      return c.json({
        runners,
        orchestratorModel: state.orchestratorModel,
      } satisfies RunnersResponse);
    } catch (err) {
      return failure(c, err, 'list runners');
    }
  });

  router.put('/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const { enabled } = await jsonObject<{ enabled?: unknown }>(c);
      // A missing value is not `false`: before this, `{}` disabled the runner
      // while answering 200.
      if (typeof enabled !== 'boolean') return refuse(c, 400, 'enabled must be true or false');
      // Switching on is a new pick, judged for the caller's workspace (ADR-0052).
      await pool.enableRunner(id, enabled, c.req.query('workspace') || undefined);
      return c.json({ ok: true } satisfies OkResponse);
    } catch (err) {
      return failure(c, err, 'runner toggle', { fallback: 400 });
    }
  });

  return router;
}
