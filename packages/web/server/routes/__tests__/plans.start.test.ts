import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { Hono } from 'hono';
import { PlannerNotReadyError, RUNNER_PLAN_REFUSAL } from '@ordewell/core';
import { SessionExistsError, type OrchestratorPool } from '../../pool/orchestratorPool';
import { plansRoute } from '../plans';

/** `POST /api/plans/:sessionId/start`: planning `ordewell mcp` starts and nobody watches (ADR-0083). */

const leaseFile = (id: string, ws: string): string => join(ws, '.ordewell', 'sessions', id, 'lease.json');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plans-start-'));
  dirs.push(dir);
  return dir;
}

function appFor(startUnattendedPlanning: OrchestratorPool['startUnattendedPlanning']) {
  const app = new Hono();
  app.route('/api/plans', plansRoute({ startUnattendedPlanning, workspacesHeld: () => [] } as unknown as OrchestratorPool));
  return app;
}

function post(app: Hono, body: unknown) {
  return app.request('/api/plans/session-1/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('POST /:sessionId/start', () => {
  it('answers with the session id once the goal is admitted, while its first turn runs on', async () => {
    const ws = workspace();
    const start = vi.fn(async () => undefined);
    const res = await post(appFor(start), { goal: 'Add a CSV export', runners: ['codex'], workspace: ws, ancestry: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionId: 'session-1' });
    expect(start).toHaveBeenCalledWith('session-1', 'Add a CSV export', ['codex'], ws);
  });

  it('refuses a goal-less request', async () => {
    const start = vi.fn(async () => undefined);
    const res = await post(appFor(start), { workspace: workspace() });
    expect(res.status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it('says a planner that cannot plan as the daemon does everywhere, with the reason as data', async () => {
    const start = vi.fn(async () => { throw new PlannerNotReadyError({ code: 'no_key', provider: 'anthropic', label: 'Anthropic', keyEnvVar: 'ANTHROPIC_API_KEY' }); });
    const res = await post(appFor(start), { goal: 'Add a CSV export', workspace: workspace() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'planner_not_ready', plannerNotReady: { code: 'no_key' } });
  });

  it('says a saved session\'s id is taken with a code a client can continue the session on', async () => {
    const start = vi.fn(async () => { throw new SessionExistsError('session-1'); });
    const res = await post(appFor(start), { goal: 'Add a CSV export', workspace: workspace() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'session_exists' });
  });

  // A runner's process group is POSIX's: on Windows none is recorded, and layers 1 and 3 carry the guard (ADR-0083 S4).
  it.skipIf(process.platform === 'win32')('refuses a caller whose ancestor leads a runner group a live lease records', async () => {
    const ws = workspace();
    const file = leaseFile('session-running', ws);
    mkdirSync(dirname(file), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(file, JSON.stringify({ hostId: 'h', pid: process.pid, since: now, heartbeatAt: now, runnerGroups: [424242] }));
    const start = vi.fn(async () => undefined);

    const refused = await post(appFor(start), { goal: 'Plan inside a run', workspace: ws, ancestry: [{ pid: 9001, pgid: 9001 }, { pid: 424242, pgid: 424242 }] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: RUNNER_PLAN_REFUSAL, code: 'refused' });
    expect(start).not.toHaveBeenCalled();

    // The host's own pid is no runner group: a client beside the host is a person's.
    const beside = await post(appFor(start), { goal: 'Plan', workspace: ws, ancestry: [{ pid: 9001, pgid: 9001 }, { pid: process.pid, pgid: process.pid }] });
    expect(beside.status).toBe(200);
  });
});
