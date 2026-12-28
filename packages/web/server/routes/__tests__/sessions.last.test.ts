import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Hono } from 'hono';
import { createEmptyPlan, saveSession, type LastGoalResponse } from '@ordewell/core';
import { removeDir } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { sessionsRoute } from '../sessions';

let workspace: string;
let pool: OrchestratorPool;
beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ordewell-last-route-')));
  pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
});
afterEach(async () => {
  pool.destroyAll();
  await removeDir(workspace);
});

const last = async (): Promise<{ status: number; body: LastGoalResponse }> => {
  const response = await new Hono().route('/api/sessions', sessionsRoute(pool)).request(`/api/sessions/last?workspace=${encodeURIComponent(workspace)}`);
  return { status: response.status, body: await response.json() as LastGoalResponse };
};

describe('GET /api/sessions/last', () => {
  it('answers null in a workspace with no session, not a session called last that is missing', async () => {
    expect(await last()).toEqual({ status: 200, body: { last: null } });
  });

  it('says a live run waits on the user when the Sessions list does, though no task\'s status says so', async () => {
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], generatedAt: '2026-01-01T00:00:00.000Z' }, 'At a merge gate', workspace, 'session-11111111');
    vi.spyOn(pool, 'listedActivity').mockReturnValue({ run: { live: true, done: 1, total: 2 }, needsYou: { count: 1 } });

    expect((await last()).body.last).toMatchObject({ run: 'running', waiting: 1 });
  });

  it('names the last session, past a damaged file it leaves in place', async () => {
    saveSession({ ...createEmptyPlan(), runners: ['claude-code'], generatedAt: '2026-01-01T00:00:00.000Z' }, 'Tidy the build', workspace, 'session-11111111');
    const sessions = join(workspace, '.ordewell', 'sessions');
    writeFileSync(join(sessions, 'broken.json'), '{');

    expect(await last()).toEqual({ status: 200, body: { last: { sessionId: 'session-11111111', goal: 'Tidy the build', done: 0, total: 0, passed: true } } });
    expect(readdirSync(sessions)).toContain('broken.json');
  });
});
