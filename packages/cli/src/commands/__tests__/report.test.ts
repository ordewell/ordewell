import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { readFileSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { ApiClient } from '../../apiClient';

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  readLastSession: () => null,
}));

// Resolved as the command resolves --workspace, so on Windows it is a drive path.
const WORKSPACE = resolve('/Users/someone/projects/shop');

function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });
}

async function capture(fn: () => Promise<void>): Promise<string> {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(m); });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return logs.join('\n');
}

const pass = (name: string, detail: string) => ({ name, passed: true, skipped: false, detail });

/** A finished run: one AI task that passed, one script task that passed, one that failed, one skipped. */
const SESSION = {
  meta: {
    id: 'session-20261201-abcd1234',
    goal: `Add a cart page to ${WORKSPACE}/web`,
    runners: ['claude-code'],
    taskCount: 4,
    status: 'approved',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:42:30.000Z',
  },
  plan: {
    pendingTasks: [
      {
        id: 'task-1', order: 1, type: 'ai', title: 'Build the cart page', status: 'completed',
        assignedRunner: 'claude-code',
        assignedModel: { modelId: 'claude-sonnet-5-5', modelLabel: 'Sonnet 5.5' },
        verdict: {
          outcome: 'pass', reason: 'Runner reported done', decidedAt: '2026-12-01T10:20:00.000Z',
          checks: [
            pass('task_complete', 'the runner called task_complete: done'),
            pass('exit_code', 'exit 0'),
            { name: 'protected_paths', passed: true, skipped: true, detail: 'nothing protected' },
          ],
        },
        handoff: { summary: 'Cart page added', findings: [], findingCount: 0, commit: { subject: 'Add the cart page' } },
        attemptUsage: [{ attempt: 1, runner: 'claude-code', startedAt: '2026-12-01T10:00:05.000Z', endedAt: '2026-12-01T10:20:00.000Z', wallTimeMs: 1_195_000, totals: {} }],
      },
      {
        id: 'task-2', order: 2, type: 'script', title: 'Run the test suite', status: 'completed',
        assignedRunner: 'claude-code', dependencies: ['task-1'],
        verdict: {
          outcome: 'pass', reason: 'exit 0', decidedAt: '2026-12-01T10:30:00.000Z',
          checks: [pass('script_exit', `npm test exited 0 in ${WORKSPACE}/web`)],
        },
        attemptUsage: [{ attempt: 1, runner: 'script', startedAt: '2026-12-01T10:20:10.000Z', endedAt: '2026-12-01T10:30:00.000Z', wallTimeMs: 590_000, totals: {} }],
      },
      {
        id: 'task-3', order: 3, type: 'ai', title: 'Wire the checkout', status: 'failed',
        assignedRunner: 'codex',
        assignedModel: { modelId: 'gpt-5', modelLabel: 'GPT-5' },
        verdict: {
          outcome: 'fail', reason: 'Runner reported failed', decidedAt: '2026-12-01T10:42:00.000Z',
          checks: [{ name: 'task_complete', passed: false, skipped: false, detail: 'the runner called task_complete: failed' }],
        },
        attemptUsage: [{ attempt: 1, runner: 'codex', startedAt: '2026-12-01T10:30:10.000Z', endedAt: '2026-12-01T10:42:30.000Z', wallTimeMs: 740_000, totals: {} }],
      },
      { id: 'task-4', order: 4, type: 'ai', title: 'Polish the copy', status: 'skipped', assignedRunner: 'claude-code' },
    ],
  },
};

describe('handleReport', () => {
  let outDir = '';
  afterEach(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
    outDir = '';
  });

  async function reportOf(session: unknown, args: string[]): Promise<string> {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(session));
    });
    try {
      const { handleReport } = await import('../report');
      return await capture(() => handleReport(['--workspace', WORKSPACE, ...args], new ApiClient(srv.port)));
    } finally {
      srv.close();
    }
  }

  it('prints the goal, each task with its agent and model, the evidence, the counts, the elapsed time and the footer', async () => {
    const out = await reportOf(SESSION, ['--run', 'session-20261201-abcd1234']);

    expect(out).toContain('# Ordewell run report');
    expect(out).toContain('Add a cart page to web');
    expect(out).toContain('1. **Build the cart page**: passed. claude-code, Sonnet 5.5.');
    expect(out).toContain('Evidence: task_complete passed (the runner called task_complete: done); exit_code passed (exit 0)');
    expect(out).toContain('Commit message: Add the cart page');
    expect(out).not.toContain('protected_paths');
    expect(out).toContain('2. **Run the test suite**: passed. script, no model.');
    expect(out).toContain('Evidence: script_exit passed (npm test exited 0 in web)');
    expect(out).toContain('3. **Wire the checkout**: failed. codex, GPT-5.');
    expect(out).toContain('4. **Polish the copy**: skipped.');
    expect(out).toContain('2 passed, 1 failed, 0 blocked, 1 skipped, of 4 tasks');
    // 10:00:05 to 10:42:30
    expect(out).toContain('**Elapsed:** 42m 25s');
    expect(out.trimEnd().split('\n').at(-1)).toBe('Planned with Ordewell: https://github.com/ordewell/ordewell');
  });

  it('writes no numbered list where Markdown would count other numbers than the tasks have', async () => {
    const [first, second] = SESSION.plan.pendingTasks;
    const out = await reportOf({ ...SESSION, plan: { pendingTasks: [{ ...second, order: 5, position: 0 }, { ...first, order: 1, position: 1 }] } }, ['--run', 'session-20261201-abcd1234']);

    expect(out.split('\n').filter((line) => /^\S.*\*\*.*: passed/.test(line)).map((line) => line.slice(0, 8))).toEqual(['- 5 **Ru', '- 1 **Bu']);
  });

  it('writes the same Markdown to --output and says where', async () => {
    outDir = mkdtempSync(join(tmpdir(), 'ordewell-report-'));
    const file = join(outDir, 'report.md');
    const printed = await reportOf(SESSION, ['--run', 'session-20261201-abcd1234', '--output', file]);

    expect(printed).toContain(`Wrote ${file}`);
    expect(readFileSync(file, 'utf8')).toContain('# Ordewell run report');
  });

  it('shows no absolute home path, no credential and no live @mention, whatever a task wrote', async () => {
    const session = {
      ...SESSION,
      meta: { ...SESSION.meta, goal: 'Fix it in /home/dana/work/other and ping @octocat' },
      plan: { pendingTasks: [{
        ...SESSION.plan.pendingTasks[0],
        title: 'Read C:\\Users\\Dana\\notes.txt',
        verdict: {
          outcome: 'pass', reason: 'ok', decidedAt: '',
          checks: [pass('script_exit', 'ran with ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 in /Users/dana/.config/x')],
        },
      }] },
    };
    const out = await reportOf(session, ['--run', 'session-20261201-abcd1234']);

    expect(out).not.toMatch(/\/Users\/|\/home\/|C:\\Users|dana/i);
    expect(out).not.toContain('sk-ant-api03');
    expect(out).not.toMatch(/@octocat/);
  });

  it('reports the most recently updated run when none is named', async () => {
    const older = { ...SESSION.meta, id: 'session-old', goal: 'old goal', updatedAt: '2026-11-01T00:00:00.000Z' };
    const requested: string[] = [];
    const srv = await startServer((req, res) => {
      requested.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url?.includes('/sessions/') ? SESSION : [older, SESSION.meta]));
    });
    try {
      const { handleReport } = await import('../report');
      const out = await capture(() => handleReport(['--workspace', WORKSPACE], new ApiClient(srv.port)));
      expect(out).toContain('Add a cart page to web');
      expect(requested.some((url) => url.includes('session-20261201-abcd1234'))).toBe(true);
    } finally {
      srv.close();
    }
  });
});
