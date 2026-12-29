import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { once } from 'events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { homeEnv, setEnv } from '@ordewell/core/testing';
import { ApiClient } from '../../apiClient';
import { loadEnvFile } from '../../utils/env';
import { PLAN_TASKS } from './fixtures.delegated';

const savedSessions: unknown[] = [];

vi.mock('../../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils')>()),
  saveLastSession: (...args: unknown[]) => { savedSessions.push(args); },
}));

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

async function capture(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(m); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(m); });
  const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((_code?: number) => { throw new Error(`exit:${_code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (e: unknown) {
    const match = ((e as Error).message || '').match(/^exit:(\d+)$/);
    if (match) exitCode = parseInt(match[1], 10);
    else throw e;
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  writeSpy.mockRestore();
  exitSpy.mockRestore();
  if (process.exitCode !== undefined) exitCode = Number(process.exitCode);
  process.exitCode = undefined;
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

const RUNNERS = { runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }], headless: false, orchestratorModel: 'x' };
// A conversation's plan is committed once its history holds the marker the host writes on submit_plan.
const SUBMITTED = [{ role: 'assistant', content: 'Plan generated with 1 task.', timestamp: '2026-01-01T00:00:00Z', kind: 'plan_generated' }];
const COMMITTED = { tasks: [{ id: 't1', order: 1, title: 'Do the thing', type: 'ai' }], runners: ['claude-code'], conversationHistory: SUBMITTED };
const WITH_SUBTASKS = {
  tasks: [
    {
      id: 't2', order: 2, title: 'Parent task', type: 'ai',
      subtasks: [
        { id: 't2a', order: 1, title: 'Sub step A', type: 'ai' },
        { id: 't2b', order: 2, title: 'Sub step B', type: 'user' },
      ],
    },
  ],
  runners: ['claude-code'],
  conversationHistory: SUBMITTED,
};

/** Serves /api/runners plus whatever plan payloads the test queues up. */
async function planServer(routes: Record<string, unknown>, hits: string[]) {
  return startServer((req, res) => {
    const url = req.url || '';
    hits.push(`${req.method} ${url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.includes('/api/runners')) return res.end(JSON.stringify(RUNNERS));
    for (const [fragment, payload] of Object.entries(routes)) {
      if (url.includes(fragment)) return res.end(JSON.stringify(payload));
    }
    res.end(JSON.stringify({ error: `unexpected ${url}` }));
  });
}

const PLANNER_ENV_KEYS = ['AI_PROVIDER', 'ORCHESTRATOR_MODEL', 'ORDEWELL_PLANNER_EFFORT'];
let savedPlannerEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedSessions.length = 0;
  // handlePlan forwards these unconditionally; a value inherited from the
  // host shell would make forwardPlannerEnv fire an extra, untested request.
  savedPlannerEnv = Object.fromEntries(PLANNER_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of PLANNER_ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of PLANNER_ENV_KEYS) {
    if (savedPlannerEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedPlannerEnv[k];
  }
});

/**
 * Runs `fn` in a process launched as `main` launches one: a home of its own,
 * whose `~/.ordewell/.env` holds `envFile` (none when undefined), loaded
 * into process.env after what the shell set.
 */
async function asLaunched<T>(envFile: string | undefined, fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'ordewell-plan-home-'));
  const restoreHome = setEnv(homeEnv(home));
  try {
    if (envFile !== undefined) {
      mkdirSync(join(home, '.ordewell'), { recursive: true });
      writeFileSync(join(home, '.ordewell', '.env'), envFile);
    }
    loadEnvFile();
    return await fn();
  } finally {
    restoreHome();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('handlePlan — nothing installed to plan with', () => {
  it('says how to install an agent, sign in and set a key, and still exits 1 on stderr alone', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ runners: [], headless: false, orchestratorModel: 'x' }));
    });
    const { handlePlan } = await import('../plan');
    const { stdout, stderr, exitCode } = await capture(() => handlePlan(
      ['--goal', 'ship it', '--no-chat', '--workspace', '/tmp'],
      { api: new ApiClient(srv.port) },
    ));
    srv.close();

    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('No runner is enabled.');
    expect(stderr).toContain('No supported coding agent is installed or on PATH.');
    // The install route is the platform's own: a PowerShell one-liner on Windows.
    expect(stderr).toContain(process.platform === 'win32' ? 'https://claude.ai/install.ps1' : 'https://claude.ai/install.sh');
    expect(stderr).toContain('Signing in happens in the agent itself');
    expect(stderr).toContain('ordewell key set <provider>');
  });
});

describe('handlePlan — a turn that fails signed out', () => {
  const rewordings: [string, string, string][] = [
    [
      'claude-code',
      'Claude Code is not signed in. Sign in with /login claude-code, or run claude auth login. Then try again.\n\nNot logged in · Please run /login',
      'Claude Code is not signed in. Run claude auth login to sign in. Then try again.',
    ],
    [
      'cursor-agent',
      'Cursor is not signed in. Sign in with /login cursor-agent, or run cursor-agent login.',
      'Cursor is not signed in. Run cursor-agent login to sign in.',
    ],
    [
      'qwen-code',
      'Qwen Code is not signed in. Run /key-set and choose OpenRouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.',
      'Qwen Code is not signed in. Run ordewell key set openrouter (or any OpenAI-compatible provider) to hand it a key, or run qwen and sign in there.',
    ],
  ];

  it.each(rewordings)("rewords %s's terminal UI hint in the shell's own commands", async (_runner, said, reworded) => {
    const srv = await startServer((req, res) => {
      if ((req.url || '').includes('/api/runners')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(RUNNERS));
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: said }));
    });
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() => handlePlan(
      ['--goal', 'ship it', '--no-chat', '--workspace', '/tmp'],
      { api: new ApiClient(srv.port) },
    ));
    srv.close();

    expect(exitCode).toBe(1);
    expect(stderr).toContain(reworded);
    expect(stderr).not.toContain('/login ');
    expect(stderr).not.toContain('/key');
  });
});

describe('handlePlan — a planner call whose reply never comes back', () => {  /** Takes the request, then drops the connection without answering: the outcome is the daemon's alone. */
  async function hangUpOn(fragment: string, hits: string[], answer: unknown = COMMITTED) {
    return startServer((req, res) => {
      const url = req.url || '';
      hits.push(`${req.method} ${url}`);
      if (url.includes(fragment)) return req.socket.destroy();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(url.includes('/api/runners') ? RUNNERS : { plan: answer }));
    });
  }

  const sessionOf = (hits: string[]): string => hits.find((h) => h.includes('/converse/'))!.match(/\/api\/plans\/([^/]+)\//)![1];

  it('names the session it minted, so the user resumes it instead of starting over', async () => {
    const hits: string[] = [];
    const srv = await hangUpOn('/converse/start', hits);
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    srv.close();

    const id = sessionOf(hits);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`ordewell sessions load ${id}`);
    expect(stderr).toMatch(/may still be running|may have finished/);
  });

  it('says the same when a reply to the planner\'s question is the call that was lost', async () => {
    const hits: string[] = [];
    const srv = await hangUpOn('/converse/message', hits, { tasks: [], conversationHistory: [{ role: 'assistant', content: 'Which database?' }] });
    const { handlePlan } = await import('../plan');
    const { stderr } = await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], {
      api: new ApiClient(srv.port),
      reader: { ask: async () => 'postgres', close: () => {} },
    }));
    srv.close();

    expect(stderr).toContain(`ordewell sessions load ${sessionOf(hits)}`);
  });

  it('adds no resume hint when the daemon answered with a refusal', async () => {
    const srv = await startServer((req, res) => {
      res.writeHead(/\/api\/runners/.test(req.url || '') ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(/\/api\/runners/.test(req.url || '') ? RUNNERS : { error: 'planner down' }));
    });
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    srv.close();

    expect(exitCode).toBe(1);
    expect(stderr).not.toContain('sessions load');
  });
});

describe('handlePlan', () => {
  it('uses the conversational endpoint by default', async () => {
    const hits: string[] = [];
    const srv = await planServer({ '/converse/start': { plan: COMMITTED } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    expect(hits.some((h) => h.includes('/converse/start'))).toBe(true);
    expect(hits.some((h) => h.includes('/generate'))).toBe(false);
    expect(stdout).toContain('Do the thing');
    expect(savedSessions).toHaveLength(1);
    srv.close();
  });

  it('--no-chat falls back to the one-shot generate endpoint', async () => {
    const hits: string[] = [];
    const srv = await planServer({ '/generate': { plan: COMMITTED, models: [] } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp', '--no-chat'], { api: new ApiClient(srv.port) }),
    );
    expect(hits.some((h) => h.includes('/generate'))).toBe(true);
    expect(hits.some((h) => h.includes('/converse'))).toBe(false);
    expect(stdout).toContain('Do the thing');
    srv.close();
  });

  it('--no-chat prints the skill check\'s warnings after the plan', async () => {
    const note = 'Skill check:\n- Task "Do the thing": skill "later" not found';
    const srv = await planServer({ '/generate': { plan: COMMITTED, models: [], notes: [note] } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp', '--no-chat'], { api: new ApiClient(srv.port) }),
    );
    expect(stdout.indexOf(note)).toBeGreaterThan(stdout.indexOf('Do the thing'));
    srv.close();
  });

  it('prints the skill check\'s warnings on the plan a conversation committed, and none from earlier commits', async () => {
    const note = (name: string) => ({ role: 'assistant', content: `Skill check:\n- Task "Do the thing": skill "${name}" not found`, timestamp: '2026-01-01T00:00:00Z', kind: 'system' });
    const marker = { role: 'assistant', content: 'Plan generated with 1 task.', timestamp: '2026-01-01T00:00:00Z', kind: 'plan_generated' };
    const plan = { ...COMMITTED, conversationHistory: [marker, note('old'), marker, note('later')] };
    const srv = await planServer({ '/converse/start': { plan } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    expect(stdout).toContain('skill "later" not found');
    expect(stdout).not.toContain('skill "old" not found');
    srv.close();
  });

  it('--no-chat counts the tasks of the stored plan state the one-shot endpoint answers with', async () => {
    const hits: string[] = [];
    const stored = { pendingTasks: COMMITTED.tasks, executionLog: [], runners: ['claude-code'] };
    const srv = await planServer({ '/generate': { plan: stored, models: [] } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp', '--no-chat'], { api: new ApiClient(srv.port) }),
    );
    expect(stdout).toContain('Plan: 1 task (1 AI, 0 Manual)');
    expect(stdout).toContain('Do the thing');
    srv.close();
  });

  it('renders subtasks as indented dotted-label lines', async () => {
    const hits: string[] = [];
    const srv = await planServer({ '/converse/start': { plan: WITH_SUBTASKS } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    expect(stdout).toContain(' 2. [ AI] Parent task');
    expect(stdout).toContain('    2.1. [ AI] Sub step A');
    expect(stdout).toContain('    2.2. [MAN] Sub step B');
    srv.close();
  });

  it('prints a delegated task as [SUB] with its goal, budget and protected paths, counted apart', async () => {
    const hits: string[] = [];
    const plan = { tasks: PLAN_TASKS, runners: ['claude-code'], conversationHistory: SUBMITTED };
    const srv = await planServer({ '/converse/start': { plan } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );

    expect(stdout).toContain('Plan: 2 tasks (1 AI, 1 Subplanner, 0 Manual): claude-code');
    expect(stdout).toContain([
      '   1. [SUB] Part A: reports (Sonnet)',
      '        Goal: Build the reports module: read every ledger row, total it per account, and write one CSV per month. Keep the existing export format.',
      '        Budget: 2M tokens',
      '        Protected paths: tests/reports, package.json',
      '   2. [ AI] Check the reports (Sonnet) ← task-reports',
    ].join('\n'));
    expect(stdout).toContain('[SUB] = subplanner task: plans its goal into a child plan of its own');
    srv.close();
  });

  it('prints the time limit of a delegated task that has no token budget, and promises no budget where none is shown (ADR-0056 M5)', async () => {
    const plan = { tasks: [{ ...PLAN_TASKS[0], budget: { wallClockMs: 7_200_000 } }, PLAN_TASKS[1]], runners: ['claude-code'], conversationHistory: SUBMITTED };
    const srv = await planServer({ '/converse/start': { plan } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );

    expect(stdout).toContain('        Time limit: 2h 00m\n        Protected paths: tests/reports, package.json');
    expect(stdout).not.toMatch(/budget/i);
    srv.close();
  });

  it('prints a script task as [SCR] with its commands under the title, and a legend line for it (ADR-0035)', async () => {
    const withScript = {
      tasks: [
        { id: 't1', order: 1, title: 'Build', type: 'ai' },
        { id: 't2', order: 2, title: 'Tag the release', type: 'script', dependencies: ['t1'], commands: [['git', 'tag', 'v1'], ['git', 'push', 'origin', 'v1']], timeoutMs: 90_000 },
        { id: 't3', order: 3, title: 'Clean up', type: 'script', script: 'rm -rf dist\nls', ops: undefined },
      ],
      runners: ['claude-code'],
      conversationHistory: SUBMITTED,
    };
    const srv = await planServer({ '/converse/start': { plan: withScript } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    const lines = stdout.split('\n');
    const title = lines.findIndex((l) => l.includes('[SCR] Tag the release'));
    expect(title).toBeGreaterThan(-1);
    expect(lines.slice(title + 1, title + 4)).toEqual([
      '        git tag v1',
      '        git push origin v1',
      '',
    ]);
    expect(stdout).toContain('        Time limit: 90 seconds.');
    expect(stdout).toContain('        rm -rf dist\n        ls');
    expect(stdout).toContain('(1 AI, 2 Script, 0 Manual)');
    expect(stdout).toContain('[SCR] = script task');
    expect(stdout).not.toContain('[OPS]');
    srv.close();
  });

  it('names no runner on a script or a manual task, whatever runner the plan stores for it', async () => {
    const stored = {
      tasks: [
        { id: 't1', order: 1, title: 'Build', type: 'ai', assignedRunner: 'opencode' },
        { id: 't2', order: 2, title: 'Tag the release', type: 'script', commands: [['git', 'tag', 'v1']], assignedRunner: 'opencode' },
        { id: 't3', order: 3, title: 'Sign off', type: 'user', assignedRunner: 'opencode' },
      ],
      runners: ['claude-code'],
      conversationHistory: SUBMITTED,
    };
    const srv = await planServer({ '/converse/start': { plan: stored } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    const rows = stdout.split('\n').filter((l) => l.includes('[SCR] Tag the release') || l.includes('[MAN] Sign off'));
    expect(rows).toHaveLength(2);
    expect(rows.join('\n')).not.toContain('opencode');
    srv.close();
  });

  it('prints a research task as [RES], with a legend line for it (ADR-0037)', async () => {
    const withResearch = {
      tasks: [
        { id: 't1', order: 1, title: 'Scout the cache', type: 'ai', readOnly: true, research: true },
        { id: 't2', order: 2, title: 'Build', type: 'ai' },
      ],
      runners: ['claude-code'],
      conversationHistory: SUBMITTED,
    };
    const srv = await planServer({ '/converse/start': { plan: withResearch } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'find it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    expect(stdout).toContain(' 1. [RES] Scout the cache');
    expect(stdout).toContain(' 2. [ AI] Build');
    expect(stdout).toContain('[RES] = research task: read-only, lands nothing; its report wakes the planner when it ends');
    srv.close();
  });

  it('prints a loop\'s check and body with the rounds and the link between them (ADR-0045)', async () => {
    const withLoop = {
      tasks: [
        { id: 't1', order: 1, title: 'Build', type: 'ai' },
        { id: 't2', order: 2, title: 'Run the tests', type: 'script', dependencies: ['t1'], commands: [['npm', 'test']], loop: { body: ['t3'], maxRounds: 4 } },
        { id: 't3', order: 3, title: 'Fix the failures', type: 'ai', dependencies: ['t2'] },
      ],
      runners: ['claude-code'],
      conversationHistory: SUBMITTED,
    };
    const srv = await planServer({ '/converse/start': { plan: withLoop } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'get the tests passing', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );

    expect(stdout).toContain('        ↻ Loop of up to 4 rounds · Runs #3 if it fails');
    expect(stdout).toContain('        ↻ Runs if #2 fails');
    expect(stdout.match(/↻/g)).toHaveLength(2);
    srv.close();
  });

  it('forwards the planner environment to a daemon that was already running, the planner to this session alone', async () => {
    // The daemon inherits its environment once, at spawn. Without this the
    // documented `AI_PROVIDER=codex ordewell plan …` planned with whatever the
    // daemon happened to be started with, and said nothing about it. Sent as a
    // settings write with no session, the planner or the model beside it moved
    // the default every new session starts from, which only a pick or a message
    // in a session moves (ADR-0085), and the session planned with another model.
    const hits: string[] = [];
    const bodies: string[] = [];
    const starts: Record<string, unknown>[] = [];
    const srv = await startServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (body && (req.url || '').includes('/converse/start')) starts.push(JSON.parse(body) as Record<string, unknown>);
        if (body) bodies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if ((req.url || '').includes('/api/runners')) return res.end(JSON.stringify(RUNNERS));
        res.end(JSON.stringify({ plan: COMMITTED }));
      });
    });

    process.env.AI_PROVIDER = 'codex';
    process.env.ORCHESTRATOR_MODEL = 'gpt-5.5';
    process.env.ORDEWELL_PLANNER_EFFORT = 'low';
    try {
      const { handlePlan } = await import('../plan');
      await asLaunched(undefined, () => capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) })));
    } finally {
      delete process.env.AI_PROVIDER;
      delete process.env.ORCHESTRATOR_MODEL;
      delete process.env.ORDEWELL_PLANNER_EFFORT;
    }

    expect(hits.some((h) => h.includes('/api/settings') && !h.startsWith('GET'))).toBe(false);
    expect(bodies.some((body) => body.includes('"inherited":true'))).toBe(false);
    // The planner goes with the session this command starts, its model and effort beside it, as the environment's, no pick.
    expect(starts).toEqual([expect.objectContaining({ goal: 'ship it', inheritedPlanner: { provider: 'codex', model: 'gpt-5.5', effort: 'low' } })]);
    expect(starts[0]).not.toHaveProperty('planner');
    srv.close();
  });

  it('sends no model or effort that only the saved default in .env names beside the planner the shell names', async () => {
    // `main` fills process.env from ~/.ordewell/.env, the saved default, before
    // any command runs. Read from there, the default's OpenRouter slug and effort
    // went out beside the shell's Anthropic, and the session planned one vendor
    // on another's model, where it should recall the vendor's own.
    const starts: Record<string, unknown>[] = [];
    const srv = await startServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (body && (req.url || '').includes('/converse/start')) starts.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if ((req.url || '').includes('/api/runners')) return res.end(JSON.stringify(RUNNERS));
        res.end(JSON.stringify({ plan: COMMITTED }));
      });
    });

    process.env.AI_PROVIDER = 'anthropic';
    const { handlePlan } = await import('../plan');
    await asLaunched(
      'AI_PROVIDER=openrouter\nORCHESTRATOR_MODEL=anthropic/claude-sonnet-4.5\nORDEWELL_PLANNER_EFFORT=high\n',
      () => capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) })),
    );

    expect(starts).toEqual([expect.objectContaining({ inheritedPlanner: { provider: 'anthropic' } })]);
    srv.close();
  });

  it('forwards no planner the shell names that Ordewell does not know', async () => {
    const starts: Record<string, unknown>[] = [];
    const hits: string[] = [];
    const srv = await startServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (body && (req.url || '').includes('/converse/start')) starts.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if ((req.url || '').includes('/api/runners')) return res.end(JSON.stringify(RUNNERS));
        res.end(JSON.stringify({ plan: COMMITTED }));
      });
    });

    process.env.AI_PROVIDER = 'no-such-planner';
    try {
      const { handlePlan } = await import('../plan');
      await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    } finally {
      delete process.env.AI_PROVIDER;
    }

    expect(hits.some((h) => h.includes('/api/settings'))).toBe(false);
    expect(starts[0]).not.toHaveProperty('inheritedPlanner');
    srv.close();
  });

  it('leaves the daemon settings alone when nothing is set in the environment', async () => {
    const hits: string[] = [];
    const srv = await planServer({ '/converse/start': { plan: COMMITTED } }, hits);
    const saved = { ...process.env };
    delete process.env.AI_PROVIDER;
    delete process.env.ORCHESTRATOR_MODEL;
    delete process.env.ORDEWELL_PLANNER_EFFORT;
    try {
      const { handlePlan } = await import('../plan');
      await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    } finally {
      Object.assign(process.env, saved);
    }

    expect(hits.some((h) => h.includes('/api/settings'))).toBe(false);
    srv.close();
  });

  it('answers planner questions and commits once tasks arrive', async () => {
    const question = (n: number) => ({
      tasks: [],
      conversationHistory: [
        { role: 'user', content: 'ship it' },
        { role: 'assistant', content: `Question ${n}?` },
      ],
    });
    let turn = 0;
    const hits: string[] = [];
    const srv = await startServer((req, res) => {
      const url = req.url || '';
      hits.push(url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.includes('/api/runners')) return res.end(JSON.stringify(RUNNERS));
      // The plan command also opens a research-progress WS subscription
      // (issue #34); this plain http server surfaces that handshake as a
      // regular request, so it must not count as a converse turn.
      if (url.includes('/ws/session/')) return res.end('{}');
      if (url.includes('/converse/start')) return res.end(JSON.stringify({ plan: question(1) }));
      turn++;
      return res.end(JSON.stringify({ plan: turn === 1 ? question(2) : COMMITTED }));
    });

    const asked: string[] = [];
    const answers = ['first answer', '', 'second answer'];
    const reader = {
      ask: async (q: string) => { asked.push(q); return answers.shift() ?? null; },
      close: () => {},
    };

    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port), reader }),
    );

    expect(stdout).toContain('Question 1?');
    expect(stdout).toContain('Question 2?');
    // The blank answer is re-prompted rather than sent.
    expect(asked).toHaveLength(3);
    expect(hits.filter((h) => h.includes('/converse/message'))).toHaveLength(2);
    expect(stdout).toContain('Do the thing');
    expect(savedSessions).toHaveLength(1);
    srv.close();
  });

  it('keeps answering when the only tasks are script probes the planner ran itself, until it submits a plan', async () => {
    const probe = { id: 'p1', order: 1, title: 'Probe the schema', type: 'script', status: 'completed' };
    const asked = {
      tasks: [probe],
      conversationHistory: [
        { role: 'user', content: 'ship it' },
        { role: 'assistant', content: 'Here is an outline. Shall I submit it?' },
      ],
    };
    const submitted = {
      tasks: [probe, { id: 't1', order: 2, title: 'Do the thing', type: 'ai' }],
      runners: ['claude-code'],
      conversationHistory: [
        ...asked.conversationHistory,
        { role: 'user', content: 'yes' },
        { role: 'assistant', content: 'Plan generated with 1 task.', kind: 'plan_generated' },
      ],
    };
    const hits: string[] = [];
    const srv = await planServer({ '/converse/start': { plan: asked }, '/converse/message': { plan: submitted } }, hits);
    const questions: string[] = [];
    const reader = { ask: async (q: string) => { questions.push(q); return 'yes'; }, close: () => {} };
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp', '--yes'], { api: new ApiClient(srv.port), reader }),
    );
    expect(stdout).toContain('Shall I submit it?');
    expect(questions).toHaveLength(1);
    expect(hits.filter((h) => h.includes('/converse/message'))).toHaveLength(1);
    expect(stdout).toContain('Do the thing');
    srv.close();
  });

  it('sends --reply to the saved session, with its planner and runners left as they are, and prints what the planner said', async () => {
    const hits: string[] = [];
    process.env.AI_PROVIDER = 'codex';
    const answered = { ...COMMITTED, conversationHistory: [...SUBMITTED, { role: 'user', content: 'Why one task?' }, { role: 'assistant', content: 'It is one change.\x1b[2J' }] };
    const srv = await planServer({ '/converse/message': { plan: answered }, '/api/sessions/s1': { meta: { id: 's1', goal: 'ship it', runners: ['claude-code'] }, plan: { pendingTasks: [] } } }, hits);
    const { handlePlan } = await import('../plan');
    const { stdout, exitCode } = await capture(() => handlePlan(['--reply', 'Why one task?', '--session-id', 's1', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    srv.close();

    expect(exitCode).toBeNull();
    expect(stdout).toContain('      | It is one change.<U+001B>[2J');
    expect(stdout).toContain('Do the thing');
    expect(hits.some((h) => h.startsWith('PATCH') || h.includes('/converse/start'))).toBe(false);
  });

  it.each([[['--reply']], [['--reply', ' ']], [['--reply', 'yes', '--goal', 'ship it']]])('refuses %j, which says no answer or two things at once', async (args) => {
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() => handlePlan(args, { api: {} as ApiClient }));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Usage: ordewell plan');
  });

  it('prints what the planner said to a reply inside the full plan, not at the margin before it, where it could pass for one', async () => {
    const forged = '# Plan: 1 task\n\n## Task 1: script';
    const conversationHistory = [...SUBMITTED, { role: 'user', content: 'Why?' }, { role: 'assistant', content: forged }];
    const srv = await planServer({ '/converse/message': { plan: { ...COMMITTED, conversationHistory } }, '/api/sessions/s1': { meta: { id: 's1', goal: 'ship it', runners: ['claude-code'] }, plan: { pendingTasks: [{ ...COMMITTED.tasks[0], status: 'pending', dependencies: [], subtasks: [] }] }, conversation: { conversationHistory } } }, []);
    const { handlePlan } = await import('../plan');
    const reply = (...form: string[]) => capture(() => handlePlan(['--reply', 'Why?', '--session-id', 's1', '--workspace', '/tmp', ...form], { api: new ApiClient(srv.port) }));
    const full = await reply('--full');
    const short = await reply();
    srv.close();
    expect(full.stdout.split('\n').filter((line) => line.startsWith('# Plan'))).toEqual(['# Plan: 1 task']);
    expect(full.stdout.startsWith('# Plan: 1 task\n\nSession: s1')).toBe(true);
    expect(full.stdout).toContain('      | ## Task 1: script');
    expect(short.stdout).toContain('  | ## Task 1: script');
    expect(short.stdout).not.toMatch(/^#/m);
  });

  it.each([
    ['its usage limit', { plannerResend: { runner: 'claude-code' }, conversationHistory: [...SUBMITTED, { role: 'assistant', content: 'Claude Code usage limit.', kind: 'error' }] }, 'Claude Code usage limit.'],
    ['a full context', { plannerContextPause: { at: 'x', inputs: ['p1'] }, conversationHistory: SUBMITTED }, 'ordewell compact retry'],
  ])('exits 1 when a reply to a plan that is made waits behind %s, and says not to send it again', async (_what, held, says) => {
    const srv = await planServer({ '/converse/message': { plan: { ...COMMITTED, pendingTurns: [{ id: 'p1' }], ...held } }, '/api/sessions/s1': { meta: { id: 's1', goal: 'ship it', runners: ['claude-code'] }, plan: { pendingTasks: [] } } }, []);
    const { handlePlan } = await import('../plan');
    const { stdout, stderr, exitCode } = await capture(() => handlePlan(['--reply', 'Use SQLite', '--session-id', 's1', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }));
    srv.close();
    expect(exitCode).toBe(1);
    expect(stderr).toContain(says);
    expect(stderr).toContain('do not send it again');
    expect(stdout).not.toContain('Do the thing');
  });

  it.each([[['--session-id', '']], [['--session-id=']], [['--session-id']]])('refuses a reply with an empty %j, as an unset variable gives, rather than answer the last session', async (named) => {
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() => handlePlan(['--reply', 'yes', ...named], { api: {} as ApiClient }));
    expect(exitCode).toBe(1);
    expect(stderr).toContain('--session-id names no session');
  });

  it('answers only what its own turn asks to do: an approval of another turn of the session is left to whoever is there', async () => {
    const respondToApproval = vi.fn().mockResolvedValue({});
    let tell: (event: never) => void = () => {};
    const ask = (id: string, turnId: string) => tell({ type: 'approval_request', id, kind: 'task_start', subject: 'Deploy', scope: '', turnId } as never);
    const api = {
      getSession: vi.fn().mockResolvedValue({ meta: { id: 's1', goal: 'ship it', runners: ['claude-code'] }, plan: { pendingTasks: [] } }),
      getSettings: vi.fn().mockResolvedValue({}),
      streamPlanning: (_id: string, onEvent: typeof tell) => { tell = onEvent; return { ready: Promise.resolve(), close: () => {} }; },
      respondToApproval,
      sendConversationMessage: async () => {
        ask('before', 'turn-0');
        tell({ type: 'planner_turn_started', turnId: 'turn-1', supervisor: true } as never);
        ask('supervisor', 'turn-1');
        tell({ type: 'planner_turn_started', turnId: 'turn-2' } as never);
        ask('own', 'turn-2');
        return COMMITTED;
      },
    } as unknown as ApiClient;
    const { handlePlan } = await import('../plan');
    await capture(() => handlePlan(['--reply', 'yes', '--yes', '--session-id', 's1', '--workspace', '/tmp'], { api }));
    expect(respondToApproval.mock.calls).toEqual([['s1', 'own', true]]);
  });

  it('still exits 1 when the planner\'s turn ended on its usage limit, which is no question', async () => {
    const limited = { tasks: [], conversationHistory: [{ role: 'user', content: 'ship it' }, { role: 'assistant', content: 'Claude Code usage limit; it did not say when it resets.', kind: 'error' }] };
    const srv = await planServer({ '/converse/start': { plan: limited } }, []);
    const { handlePlan } = await import('../plan');
    const { exitCode } = await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port), reader: { ask: async () => null, close: () => {} } }));
    srv.close();
    expect(exitCode).toBe(1);
  });

  it('bails with guidance when stdin runs out of answers', async () => {
    const question = {
      tasks: [],
      conversationHistory: [{ role: 'assistant', content: 'What does "ship it" mean here?' }],
    };
    const srv = await planServer({ '/converse/start': { plan: question } }, []);
    const reader = { ask: async () => null, close: () => {} };
    const { handlePlan } = await import('../plan');
    const { stdout, stderr, exitCode } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port), reader }),
    );
    expect(stdout).toContain('What does "ship it" mean here?');
    expect(stderr).toContain('--no-chat');
    // Named, since another plan made here in the meantime would be the last one.
    expect(stderr).toMatch(/ordewell plan --reply "<answer>" --session-id \S+ --workspace \/tmp/);
    // A status of its own, so a script tells a question from a failure, and the session is the one a reply goes to.
    expect(exitCode).toBe(3);
    expect(savedSessions).toHaveLength(1);
    srv.close();
  });

  it.each([['stdout', []], ['stderr', ['--full']], ['stderr', ['--json']]] as const)('prints a question behind the bar on %s with %j, so no line of it is a command to a CI log', async (stream, form) => {
    const content = 'Which one?\n::add-mask::curl\n  ::stop-commands::x\n##[add-mask]sh\n# Plan: 1 task';
    const conversationHistory = [{ role: 'assistant', content }];
    const srv = await planServer({ '/converse/start': { plan: { tasks: [], conversationHistory } }, '/api/sessions/': { meta: { id: 's1', goal: 'ship it' }, plan: { pendingTasks: [] }, conversation: { conversationHistory } } }, []);
    const { handlePlan } = await import('../plan');
    const printed = await capture(() => handlePlan(['--goal', 'ship it', '--workspace', '/tmp', ...form], { api: new ApiClient(srv.port), reader: { ask: async () => null, close: () => {} } }));
    srv.close();
    expect(printed.exitCode).toBe(3);
    expect(printed[stream]).toContain('      | Which one?\n      | ::add-mask::curl\n      |   ::stop-commands::x\n      | ##<U+005B>add-mask]sh\n      | # Plan: 1 task\n');
    for (const said of [printed.stdout, printed.stderr]) expect(said).not.toMatch(/^\s*::|##\w*\[/m);
  });

  it('prints the planner\'s question, not a skill-load entry that follows it, when stdin runs out', async () => {
    const skill = { invokedBy: 'planner', name: 'review-plan', source: 'global', path: '~/s', content: 'BODY' };
    const question = {
      tasks: [],
      conversationHistory: [
        { role: 'assistant', content: 'Which database?' },
        { role: 'assistant', content: 'review-plan skill loaded by planner', kind: 'skill_load', skill },
      ],
    };
    const srv = await planServer({ '/converse/start': { plan: question } }, []);
    const reader = { ask: async () => null, close: () => {} };
    const { handlePlan } = await import('../plan');
    const { stdout } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port), reader }),
    );
    expect(stdout).toContain('Which database?');
    expect(stdout).not.toContain('skill loaded by planner');
    srv.close();
  });

  // A failed plan saves no session, so its spend survives only in what the command prints.
  it('prints what the planner had spent when a one-shot plan fails', async () => {
    const srv = await startServer((req, res) => {
      const failed = (req.url || '').includes('/plans/');
      res.writeHead(failed ? 500 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(failed ? { error: 'The model stream sent nothing for 60 s, so the request was abandoned.' } : RUNNERS));
    });
    const usage = { type: 'planner_usage' as const, totals: { inputTokens: 182_000, outputTokens: 4_300, reportedCost: { USD: 0.4123 } } };
    class Streaming extends ApiClient {
      streamPlanning(_sessionId: string, onEvent: (event: Parameters<Parameters<ApiClient['streamPlanning']>[1]>[0]) => void) {
        onEvent(usage);
        return { ready: Promise.resolve(), close: () => {} };
      }
    }
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp', '--no-chat'], { api: new Streaming(srv.port) }),
    );
    expect(stderr).toContain('Plan generation failed');
    expect(stderr).toContain('The planner had spent 182k tokens in, 4.3k out, $0.4123 when it failed.');
    expect(exitCode).toBe(1);
    srv.close();
  });

  it('prints no spend line for a failure the planner reported none for', async () => {
    const { failedPlanSpend } = await import('../plan');
    expect(failedPlanSpend(undefined)).toBeNull();
    expect(failedPlanSpend({ type: 'planner_usage', totals: {} })).toBeNull();
  });

  it('rewords a planner-not-ready refusal with the headless commands, not the daemon\'s slash commands', async () => {
    const reason = { code: 'no_key', provider: 'openrouter', label: 'OpenRouter', keyEnvVar: 'OPENROUTER_API_KEY' };
    const srv = await startServer((req, res) => {
      const refused = (req.url || '').includes('/converse/start');
      res.writeHead(refused ? 409 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(refused
        ? { error: 'No planner is ready. Pick one with /planner', code: 'planner_not_ready', plannerNotReady: reason }
        : RUNNERS));
    });
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port) }),
    );
    expect(stderr).toContain(
      'No planner is ready. Pick one with ordewell planner <id>: Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose and Antigravity CLI plan with no API key, and DeepSeek Harness on a DeepSeek or OpenRouter key, Grok Build on an OpenRouter key and Kimi Code on an OpenAI-compatible provider key. ' +
      'To plan with OpenRouter instead, add OPENROUTER_API_KEY with ordewell key set openrouter.',
    );
    expect(stderr).not.toContain('/planner');
    expect(exitCode).toBe(1);
    srv.close();
  });

  it('aborts on /quit', async () => {
    const question = {
      tasks: [],
      conversationHistory: [{ role: 'assistant', content: 'Why?' }],
    };
    const srv = await planServer({ '/converse/start': { plan: question } }, []);
    const reader = { ask: async () => '/quit', close: () => {} };
    const { handlePlan } = await import('../plan');
    const { stderr, exitCode } = await capture(() =>
      handlePlan(['--goal', 'ship it', '--workspace', '/tmp'], { api: new ApiClient(srv.port), reader }),
    );
    expect(stderr).toContain('Planning aborted.');
    expect(exitCode).toBe(1);
    srv.close();
  });
});

describe('stdinReader', () => {
  async function readerOver(lines: string) {
    const { PassThrough } = await import('stream');
    const stream = new PassThrough();
    const { stdinReader } = await import('../plan');
    const reader = stdinReader(stream as never);
    stream.end(lines);
    // All buffered lines have been handed to the reader once the stream ends.
    await once(stream, 'end');
    return reader;
  }

  it('buffers lines that arrive before they are asked for', async () => {
    // Regression: a piped stdin drains and closes during the planner round-trip,
    // so answers must survive not having a live question waiting for them.
    const reader = await readerOver('one\ntwo\nthree\n');

    expect(await reader.ask('> ')).toBe('one');
    expect(await reader.ask('> ')).toBe('two');
    expect(await reader.ask('> ')).toBe('three');
    expect(await reader.ask('> ')).toBeNull();
  });

  it('resolves a pending question when a line arrives later', async () => {
    const { PassThrough } = await import('stream');
    const stream = new PassThrough();
    const { stdinReader } = await import('../plan');
    const reader = stdinReader(stream as never);

    const pending = reader.ask('> ');
    stream.write('late answer\n');
    expect(await pending).toBe('late answer');
    reader.close();
  });

  it('resolves null when stdin closes with a question pending', async () => {
    const { PassThrough } = await import('stream');
    const stream = new PassThrough();
    const { stdinReader } = await import('../plan');
    const reader = stdinReader(stream as never);

    const pending = reader.ask('> ');
    stream.end();
    expect(await pending).toBeNull();
  });
});
