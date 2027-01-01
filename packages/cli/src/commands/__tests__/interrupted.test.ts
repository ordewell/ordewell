import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERRUPTED_REASON, MCP_SURFACE_TOOL_NAMES, type SessionResponse } from '@ordewell/core';
import type { ApiClient } from '../../apiClient';
import { stripAnsi } from '../../tui/ansi';
import { MCP_TOOLS, type McpSurfaceApi } from '../mcp';
import { renderRunReport } from '../report';
import { handleRun } from '../run';

/* What the commands say of a session whose run was killed (ADR-0081). */

const verdict = (reason: string) => ({ outcome: 'fail' as const, reason, checks: [], decidedAt: '2026-10-01T00:00:00Z' });
const failed = (id: string, order: number, title: string, reason: string) =>
  ({ id, order, type: 'ai' as const, title, status: 'failed' as const, dependencies: [], verdict: verdict(reason) });
const PLAN = { pendingTasks: [failed('task-cut1', 1, 'Cut off', INTERRUPTED_REASON), failed('task-broke', 2, 'Broke', 'The tests failed.')] };

describe('ordewell report', () => {
  it('counts and names a cut task apart from a failed one', () => {
    const report = renderRunReport({ goal: 'Ship it' }, PLAN, { workspace: '/w', home: '/home/u' } as unknown as Parameters<typeof renderRunReport>[2]);
    expect(report).toContain('0 passed, 1 failed, 1 interrupted, 0 blocked');
    expect(report).toContain('**Cut off**: interrupted.');
    expect(report).toContain('**Broke**: failed.');
  });
});

describe('the MCP replies an outside agent reads', () => {
  const api = {
    getRunners: vi.fn(), startUnattendedPlanning: vi.fn(), getSessions: vi.fn(async () => [{ id: 'session-1', goal: 'Ship it', status: 'approved' }]),
    getSession: vi.fn(async () => ({ meta: { id: 'session-1', goal: 'Ship it', status: 'approved' }, plan: PLAN }) as unknown as SessionResponse),
  } as unknown as McpSurfaceApi;
  const call = (name: string) => MCP_TOOLS.find((tool) => tool.name === name)!.call({ api: async () => api }, { workspace: '/w', session: 'session-1' }, { signal: new AbortController().signal });

  it.each(['run_status', 'task_result'] as const)('%s says interrupted', async (name) => {
    expect(MCP_SURFACE_TOOL_NAMES).toContain(name);
    const { text } = await call(name);
    expect(text).toMatch(/#1 Cut off: interrupted/);
    expect(text).toMatch(/#2 Broke: failed/);
  });
});

describe('ordewell run, following a run that holds a cut task', () => {
  let written: string[];
  beforeEach(() => {
    written = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    vi.spyOn(console, 'log').mockImplementation((line: string) => { written.push(`${line}\n`); });
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

  it('lists it as interrupted, counts it apart, and ends with the exit code it had', async () => {
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: {}, plan: PLAN }),
      getSettings: vi.fn().mockResolvedValue({ run: { supervisorLevel: 'off' } }),
      executePlan: vi.fn().mockResolvedValue({ status: 'running' }),
      endExecutionStream: vi.fn(),
      streamExecution: vi.fn(async (_id: string, listener: (event: unknown) => void, onReady?: () => void) => {
        onReady?.();
        await new Promise((resolve) => { setImmediate(resolve); });
        listener({ type: 'status_update', tasks: PLAN.pendingTasks });
        const summary = { total: 2, completed: 0, failed: 2, blocked: 0, skipped: 0 };
        listener({ type: 'execution_complete', summary });
        listener({ type: 'run_concluded', summary });
      }),
    } as unknown as ApiClient;

    await handleRun(['--session-id', 's1'], api);

    const out = stripAnsi(written.join(''));
    expect(out).toMatch(/\? .*#?1.* interrupted: It was interrupted when/);
    expect(out).toMatch(/✗ .*#?2.* failed: FAIL: The tests failed\./);
    expect(out).toContain('Done. 0 completed, 1 failed, 1 interrupted, 0 blocked.');
    expect(process.exitCode).not.toBeUndefined();
  });
});
