import { Hono } from 'hono';
import type { ModelsResponse } from '@ordewell/core';
import type { OrchestratorPool } from '../pool/orchestratorPool';
import { failure } from './errors';

/** How long a `partial=1` read waits: well inside the desktop's shortest bound (Settings, 15 s) and its proxy's 30 s. */
export const PARTIAL_CATALOG_MS = 8_000;

export function modelsRoute(pool: OrchestratorPool) {
  const router = new Hono();

  router.get('/', async (c) => {
    // The catalog of the workspace's own runner environment, as its login verdict is.
    try {
      const result: ModelsResponse = await pool.getProviderModels(c.req.query('workspace'), {
        cached: c.req.query('cached') === '1',
        ...(c.req.query('refresh') === '1' ? { refresh: true } : {}),
        ...(c.req.query('partial') === '1' ? { withinMs: PARTIAL_CATALOG_MS } : {}),
        // An open session's own planner model, else the default's (ADR-0085).
        ...(c.req.query('sessionId') ? { sessionId: c.req.query('sessionId') } : {}),
      });
      return c.json(result);
    } catch (err) {
      return failure(c, err, 'list models');
    }
  });

  return router;
}
