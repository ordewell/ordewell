import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  LeftoverSweep, saveSession, sessionDataDir,
  type AdoptSessionResponse, type LegacyPlanState, type SessionListResponse, type SessionResponse,
} from '@ordewell/core';
import { FakeWorktreeIsolation } from '@ordewell/core/testing';
import { OrchestratorPool } from '../../pool/orchestratorPool';
import { sessionsRoute } from '../sessions';

/*
 * Each listed session says what its data dir holds on disk, and one whose
 * logs the sweep trimmed after 60 days unopened still opens, its
 * conversation whole, and says when they went.
 */

const DAY = 24 * 60 * 60 * 1000;
const CONVERSATION = [{ role: 'user' as const, content: 'Make the thing', timestamp: '2026-01-01T00:00:00Z' }, { role: 'assistant' as const, content: 'Here is a plan.', timestamp: '2026-01-01T00:00:01Z' }];

function plan(createdDaysAgo: number): LegacyPlanState {
  return { status: 'draft', tasks: [], runners: ['codex'], generatedAt: new Date(Date.now() - createdDaysAgo * DAY).toISOString(), lastUpdated: '', conversationHistory: CONVERSATION };
}

/** Save as the clock read 90 days ago: a save stamps `updatedAt` from the clock, and the sweep counts a save as use. */
function savedLongAgo(save: () => void): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() - 90 * DAY);
    save();
  } finally {
    vi.useRealTimers();
  }
}

describe('the sessions routes on sizes and trimmed logs', () => {
  let workspace: string;
  let pool: OrchestratorPool;
  let app: Hono;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ordewell-route-trimmed-'));
    mkdirSync(join(workspace, '.git'));
    pool = new OrchestratorPool({ accountLimitCollectors: () => [] });
    app = new Hono();
    app.route('/api/sessions', sessionsRoute(pool));
  });
  afterEach(() => {
    pool.destroyAll();
    rmSync(workspace, { recursive: true, force: true });
  });

  const ws = () => `workspace=${encodeURIComponent(workspace)}`;

  function withLog(id: string, bytes: number): string {
    const log = join(sessionDataDir(id, workspace), 'tasks', 'task-1', '1.jsonl');
    mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, 'x'.repeat(bytes));
    return log;
  }

  it('lists each session with the bytes its data dir holds', async () => {
    saveSession(plan(1), 'With logs', workspace, 's1');
    withLog('s1', 3000);
    writeFileSync(join(sessionDataDir('s1', workspace), 'research-log.json'), 'y'.repeat(500));
    saveSession(plan(1), 'Without', workspace, 's2');

    const rows = (await (await app.request(`/api/sessions?${ws()}`)).json()) as SessionListResponse;

    const sizes = Object.fromEntries(rows.map((row) => [row.id, row.dataBytes]));
    expect(sizes).toEqual({ s1: 3500, s2: 0 });
  });

  it('opens a trimmed session with its conversation, and says when its logs went', async () => {
    savedLongAgo(() => saveSession(plan(90), 'Old goal', workspace, 's1'));
    withLog('s1', 4000);
    await new LeftoverSweep({ workspace, isolation: new FakeWorktreeIsolation(), held: () => false }).run();

    const [row] = (await (await app.request(`/api/sessions?${ws()}`)).json()) as SessionListResponse;
    expect(row.trimmedAt).toBeDefined();
    expect(row.dataBytes).toBeLessThan(4000);

    const read = (await (await app.request(`/api/sessions/s1?${ws()}`)).json()) as SessionResponse;
    expect(read.meta.trimmedAt).toBe(row.trimmedAt);
    expect(read.conversation?.conversationHistory).toEqual(CONVERSATION);

    const adopted = (await (await app.request(`/api/sessions/s1/load?${ws()}`, { method: 'POST' })).json()) as AdoptSessionResponse;
    expect(adopted.ok).toBe(true);
    expect(adopted.trimmedAt).toBe(row.trimmedAt);
    expect(adopted.plan.conversationHistory).toEqual(CONVERSATION);

    // Held now, so answered from memory: it still says so.
    const live = (await (await app.request(`/api/sessions/s1?${ws()}`)).json()) as SessionResponse;
    expect(live.meta.trimmedAt).toBe(row.trimmedAt);
  });
});
