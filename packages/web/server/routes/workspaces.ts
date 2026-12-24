import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  assertWorkspaceExists,
  LeftoverMergeHold,
  LeftoverRefusal,
  type IsolationPreviewResponse,
  type LeftoverDiscardResponse,
  type LeftoverMergeResponse,
  type LeftoversResponse,
  type LeftoverSweep,
  type OkResponse,
  type ProjectsResponse,
  type WorkspacesResponse,
} from '@ordewell/core';
import { OrchestratorPool, scanWorkspaces } from '../pool/orchestratorPool';
import { offeredToPhone } from '../security/phoneGate';
import { isPhoneOrigin } from '../security/phoneOrigin';
import { failure, refuse } from './errors';

export function workspacesRoute(pool: OrchestratorPool) {
  const router = new Hono();

  // A read-only sibling of the list: it names the repositories behind one
  // workspace, while `/` keeps listing the workspaces sessions are saved under.
  router.get('/isolation-preview', async (c) => {
    try {
      const workspace = c.req.query('workspace') || process.cwd();
      assertWorkspaceExists(workspace);
      const preview = await pool.previewIsolation(workspace);
      return c.json({ preview } satisfies IsolationPreviewResponse);
    } catch (err) {
      return failure(c, err, 'read isolation preview', { message: 'Could not read the repositories' });
    }
  });

  // What earlier runs left that the sweep would not remove: read afresh, nothing removed.
  router.get('/leftovers', async (c) => {
    try {
      const workspace = c.req.query('workspace') || process.cwd();
      assertWorkspaceExists(workspace);
      return c.json((await pool.leftovers(workspace).read()) satisfies LeftoversResponse);
    } catch (err) {
      return failure(c, err, 'read leftovers');
    }
  });

  // The user's own Merge, Discard and Remove of what the list showed. Each is
  // judged again as it is asked, so a session opened since refuses it, and
  // each tells the workspace what is left once it is done.
  const act = <T>(label: string, action: (sweep: LeftoverSweep, c: Context) => Promise<T>) => async (c: Context) => {
    try {
      const workspace = c.req.query('workspace') || process.cwd();
      assertWorkspaceExists(workspace);
      const sweep = pool.leftovers(workspace);
      const answer = await action(sweep, c);
      await pool.leftoversChanged(workspace).catch(() => undefined);
      return c.json(answer);
    } catch (err) {
      // Not a refusal of the request: the user is asked, the checks named, and the yes comes in the body as `pastChecks`, as a session's Merge all takes it.
      if (err instanceof LeftoverMergeHold) return refuse(c, 409, err.message, 'merge_past_check');
      if (err instanceof LeftoverRefusal) return refuse(c, 409, err.message);
      return failure(c, err, label);
    }
  };
  router.post('/leftovers/:sessionId/merge', act('merge leftover run', async (sweep, c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    const pastChecks = typeof body === 'object' && body !== null && Reflect.get(body, 'pastChecks') === true;
    return (await sweep.merge(c.req.param('sessionId') ?? '', { pastChecks })) satisfies LeftoverMergeResponse;
  }));
  router.post('/leftovers/:sessionId/discard', act('discard leftover run', async (sweep, c) => (await sweep.discard(c.req.param('sessionId') ?? '')) satisfies LeftoverDiscardResponse));
  router.post('/leftovers/remove', act('remove leftover folder', async (sweep, c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const folder = body && typeof body === 'object' ? (body as { path?: unknown }).path : undefined;
    if (typeof folder !== 'string' || folder === '') throw new LeftoverRefusal('Name the folder to remove as `path`.');
    await sweep.removeFolder(folder);
    return { ok: true } satisfies OkResponse;
  }));

  // Where a phone may start a session; what it could not is not offered.
  router.get('/projects', (c) => {
    try {
      return c.json({ projects: offeredToPhone(pool.projects(), 'new-session') } satisfies ProjectsResponse);
    } catch (err) {
      return failure(c, err, 'list projects');
    }
  });

  router.get('/', (c) => {
    try {
      // A phone is told of no folder it may not ask about, and of the run's worktrees it may follow a session in.
      const workspaces = isPhoneOrigin(c.req.raw) ? offeredToPhone(pool.projects(), 'in-project').map(({ path }) => path).sort() : scanWorkspaces();
      return c.json({ workspaces } satisfies WorkspacesResponse);
    } catch (err) {
      return failure(c, err, 'list workspaces');
    }
  });

  return router;
}
