import { Hono } from 'hono';
import type { AddAccountRequest } from '@ordewell/core';
import { OrchestratorPool } from '../pool/orchestratorPool';
import { failure, jsonObject, refuse } from './errors';

/**
 * Runner accounts (ADR-0082): several sign-ins for one coding agent, each its
 * own runner. Each call names the workspace whose sign-in verdicts it reads;
 * the accounts themselves are the user's, the same in every workspace.
 */
export function accountsRoute(pool: OrchestratorPool) {
  const router = new Hono();
  const workspaceOf = (query: string | undefined) => query || undefined;

  router.get('/', async (c) => {
    try {
      return c.json(await pool.listAccounts(workspaceOf(c.req.query('workspace'))));
    } catch (err) {
      return failure(c, err, 'list accounts');
    }
  });

  router.post('/', async (c) => {
    try {
      const body = await jsonObject<Partial<Record<keyof AddAccountRequest, unknown>>>(c);
      if (typeof body.runner !== 'string' || typeof body.label !== 'string') return refuse(c, 400, 'An account takes { runner, label }, with id and home optional.');
      if ((body.id !== undefined && typeof body.id !== 'string') || (body.home !== undefined && typeof body.home !== 'string')) return refuse(c, 400, 'id and home are strings when given.');
      if (body.sessionId !== undefined && typeof body.sessionId !== 'string') return refuse(c, 400, 'sessionId is a string when given.');
      const request: AddAccountRequest = {
        runner: body.runner,
        label: body.label,
        ...(body.id !== undefined ? { id: body.id as string } : {}),
        ...(body.home !== undefined ? { home: body.home as string } : {}),
        // Its runner goes on in that session too, when this daemon holds it (ADR-0086).
        ...(body.sessionId ? { sessionId: body.sessionId as string } : {}),
      };
      return c.json(await pool.addAccount(request, workspaceOf(c.req.query('workspace'))));
    } catch (err) {
      return failure(c, err, 'add account', { fallback: 400 });
    }
  });

  router.patch('/:id', async (c) => {
    try {
      const { label } = await jsonObject<{ label?: unknown }>(c);
      if (typeof label !== 'string') return refuse(c, 400, 'A rename takes { label }.');
      return c.json(await pool.renameAccount(c.req.param('id'), label, workspaceOf(c.req.query('workspace'))));
    } catch (err) {
      return failure(c, err, 'rename account', { fallback: 400 });
    }
  });

  router.delete('/:id', async (c) => {
    try {
      return c.json(await pool.removeAccount(c.req.param('id'), workspaceOf(c.req.query('workspace'))));
    } catch (err) {
      return failure(c, err, 'remove account', { fallback: 400 });
    }
  });

  router.post('/:id/login', (c) => {
    try {
      return c.json(pool.accountLogin(c.req.param('id')));
    } catch (err) {
      return failure(c, err, 'account login', { fallback: 400 });
    }
  });

  return router;
}
