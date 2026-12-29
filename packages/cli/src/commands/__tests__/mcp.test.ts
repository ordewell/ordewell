import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { MCP_SURFACE_TOOL_NAMES, type SessionListEntry, type SessionResponse } from '@ordewell/core';
import { MCP_TOOLS, type McpSurfaceApi } from '../mcp';

/** ADR-0083: the read tools of `ordewell mcp`, against a fake of the daemon's client. */

const WS = path.resolve('/work/app');
const SESSION = 'session-1764800000000-ab12cd';

const LISTED: SessionListEntry[] = [
  { id: SESSION, goal: 'Add a CSV export', runners: ['claude-code', 'codex'], taskCount: 2, status: 'approved', createdAt: '2026-12-01T09:30:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' },
  { id: 'session-1764700000000-ff00ee', goal: 'Fix the login bug', runners: ['codex'], taskCount: 1, status: 'draft', createdAt: '2026-11-30T08:00:00.000Z', updatedAt: '2026-11-30T08:05:00.000Z' },
];

const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

function task(fields: Record<string, unknown>) {
  return { description: '', type: 'ai', dependencies: [], subtasks: [], ...fields };
}

const PLAN = {
  status: 'approved',
  tasks: [
    task({
      id: 'task-aaaa1111', order: 1, title: 'Write the exporter', status: 'completed', assignedRunner: 'claude-code',
      assignedModel: { modelId: 'claude-opus-5-5', modelLabel: 'Opus 5.5' }, taskMode: 'acceptEdits',
      handoff: {
        commit: { subject: 'Add CSV export' },
        summary: `Exporter in src/export.ts. GITHUB_TOKEN=${TOKEN}`,
        findings: [{ id: 'F1', severity: 'major', title: 'Dates are written in local time', detail: 'Use UTC.' }],
        findingCount: 1,
      },
      subtasks: [task({ id: 'task-cccc3333', order: 1, title: 'Escape commas', status: 'completed', assignedRunner: 'claude-code', taskMode: 'acceptEdits' })],
    }),
    task({ id: 'task-bbbb2222', order: 2, title: 'Review the exporter', status: 'in_progress', assignedRunner: 'codex', taskMode: 'read-only', dependencies: ['task-aaaa1111'] }),
  ],
};

const DETAIL: SessionResponse = {
  meta: LISTED[0],
  plan: PLAN as unknown as SessionResponse['plan'],
  run: {
    tasks: [],
    runMerge: null,
    mergeResult: null,
    handoff: { repos: [{ path: '.', integrationBranch: 'ordewell/ab12cd/integration', baseRef: '0123456789abcdef', baseBranch: 'main', landed: [] }], landed: [] },
  },
};

function fakeApi(): McpSurfaceApi {
  return {
    getRunners: vi.fn(),
    startUnattendedPlanning: vi.fn(),
    getSessions: vi.fn(async () => LISTED),
    getSession: vi.fn(async (id: string) => {
      if (id !== SESSION) throw new Error('Session not found');
      return DETAIL;
    }),
  };
}

async function call(name: string, args: Record<string, unknown>, api: McpSurfaceApi = fakeApi()) {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.call({ api: async () => api }, args, { signal: new AbortController().signal });
}

describe('the tool listing', () => {
  it('serves the read tools, read-only, under the ADR\'s names', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([...MCP_SURFACE_TOOL_NAMES]);
    for (const tool of MCP_TOOLS.filter((t) => t.name !== 'start_plan')) expect(tool.annotations).toEqual({ readOnlyHint: true });
    for (const tool of MCP_TOOLS) {
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(300);
      expect(tool.inputSchema.required).toContain('workspace');
    }
  });

  it('refuses a call without an absolute workspace, before reaching the daemon', async () => {
    const api = fakeApi();
    const missing = await call('list_sessions', {}, api);
    expect(missing).toEqual({ text: 'workspace is required: the absolute path of the project folder.', isError: true });
    const relative = await call('list_sessions', { workspace: 'app' }, api);
    expect(relative).toEqual({ text: 'workspace must be an absolute path; got "app".', isError: true });
    expect(api.getSessions).not.toHaveBeenCalled();
  });
});

describe('list_sessions', () => {
  it('lists the workspace\'s sessions, echoing the workspace', async () => {
    const reply = await call('list_sessions', { workspace: WS });
    expect(reply.isError).toBeUndefined();
    expect(reply.text.split('\n')).toEqual([
      `Workspace: ${WS}`,
      '2 sessions:',
      `- ${SESSION}: started, 2 tasks, runners claude-code, codex, created 2026-12-01 09:30. Goal: Add a CSV export`,
      '- session-1764700000000-ff00ee: draft, 1 task, runners codex, created 2026-11-30 08:00. Goal: Fix the login bug',
    ]);
  });

  it('says a run going now as the session lists do', async () => {
    const api = { ...fakeApi(), getSessions: vi.fn(async () => [{ ...LISTED[0], run: { live: true as const, done: 1, total: 2 } }]) };
    expect((await call('list_sessions', { workspace: WS }, api)).text).toContain(`- ${SESSION}: running 1/2, 2 tasks`);
  });

  it('says when there are none', async () => {
    const api = { ...fakeApi(), getSessions: vi.fn(async () => []) };
    expect((await call('list_sessions', { workspace: WS }, api)).text).toBe(`Workspace: ${WS}\nNo sessions in this workspace.`);
  });
});

describe('plan_result', () => {
  it('gives each task its runner, model and mode', async () => {
    const reply = await call('plan_result', { workspace: WS, session: SESSION });
    expect(reply.text.split('\n')).toEqual([
      `Workspace: ${WS}`,
      `Session: ${SESSION} (started)`,
      'Goal: Add a CSV export',
      'Tasks:',
      '#1 Write the exporter. Runner claude-code, model Opus 5.5, mode acceptEdits.',
      '  #1.1 Escape commas. Runner claude-code, the runner\'s default model, mode acceptEdits.',
      '#2 Review the exporter. Runner codex, the runner\'s default model, mode read-only. After #1.',
    ]);
  });

  it('takes the tail of a session id as `ordewell status` prints it', async () => {
    const reply = await call('plan_result', { workspace: WS, session: 'ab12cd' });
    expect(reply.text).toContain(`Session: ${SESSION} (started)`);
  });

  it('names an unknown session as an error', async () => {
    const reply = await call('plan_result', { workspace: WS, session: 'nope' });
    expect(reply).toEqual({ text: `Workspace: ${WS}\nNo session "nope" in ${WS}. list_sessions lists them.`, isError: true });
  });
});

describe('run_status', () => {
  it('gives each task\'s status and the run\'s branch', async () => {
    const reply = await call('run_status', { workspace: WS, session: SESSION });
    expect(reply.text.split('\n')).toEqual([
      `Workspace: ${WS}`,
      `Session: ${SESSION} (started)`,
      'Branch: ordewell/ab12cd/integration, from main @ 01234567',
      '#1 Write the exporter: completed',
      '  #1.1 Escape commas: completed',
      '#2 Review the exporter: in_progress',
    ]);
  });

  it('says no branch exists before a run', async () => {
    const api = { ...fakeApi(), getSession: vi.fn(async () => ({ ...DETAIL, run: undefined })) };
    const reply = await call('run_status', { workspace: WS, session: SESSION }, api);
    expect(reply.text).toContain('Branch: none yet; the run has not started.');
  });
});

describe('task_result', () => {
  it('reads "#2" as the number, not as another task\'s id', async () => {
    const [first, second] = PLAN.tasks;
    const plan = { ...PLAN, tasks: [{ ...first, id: '2' }, { ...second, id: '1', dependencies: ['2'] }] };
    const api = { ...fakeApi(), getSession: vi.fn(async () => ({ ...DETAIL, plan: plan as unknown as SessionResponse['plan'] })) };
    const reply = await call('task_result', { workspace: WS, session: SESSION, task: '#2' }, api);
    expect(reply.text).toContain('Review the exporter');
    expect(reply.text).not.toContain('Write the exporter');
  });

  it('gives every handoff\'s summary and findings, redacted, and no transcript', async () => {
    const reply = await call('task_result', { workspace: WS, session: SESSION });
    expect(reply.text).toContain('#1 Write the exporter: completed');
    expect(reply.text).toContain('Commit: Add CSV export');
    expect(reply.text).toContain('Exporter in src/export.ts.');
    expect(reply.text).toContain('F1 [major] Dates are written in local time');
    expect(reply.text).toContain('Use UTC.');
    expect(reply.text).not.toContain(TOKEN);
    expect(reply.text).toContain('#2 Review the exporter: in_progress. No handoff yet.');
  });

  it('gives one task\'s, by its order', async () => {
    const reply = await call('task_result', { workspace: WS, session: SESSION, task: '2' });
    expect(reply.text.split('\n')).toEqual([`Workspace: ${WS}`, `Session: ${SESSION} (started)`, '#2 Review the exporter: in_progress. No handoff yet.']);
  });

  it('names a task the plan does not have', async () => {
    const reply = await call('task_result', { workspace: WS, session: SESSION, task: '9' });
    expect(reply).toEqual({ text: `Workspace: ${WS}\nNo task "9" in session ${SESSION}. plan_result lists them.`, isError: true });
  });

  it('cuts a reply past its bound, after redacting it', async () => {
    const long = { ...PLAN.tasks[0], handoff: { summary: 'x'.repeat(30_000), findings: [], findingCount: 0 } };
    const api = { ...fakeApi(), getSession: vi.fn(async () => ({ ...DETAIL, plan: { ...PLAN, tasks: [long] } as unknown as SessionResponse['plan'] })) };
    const reply = await call('task_result', { workspace: WS, session: SESSION }, api);
    expect(reply.text.length).toBeLessThanOrEqual(20_000);
    expect(reply.text.endsWith('[Cut at 20000 characters: ask for one task with task_result(task).]')).toBe(true);
  });

  it.each(['', 'x'])('splits no character past U+FFFF where it cuts (lead "%s")', async (lead) => {
    const long = { ...PLAN.tasks[0], handoff: { summary: lead + '😀'.repeat(15_000), findings: [], findingCount: 0 } };
    const api = { ...fakeApi(), getSession: vi.fn(async () => ({ ...DETAIL, plan: { ...PLAN, tasks: [long] } as unknown as SessionResponse['plan'] })) };
    const reply = await call('task_result', { workspace: WS, session: SESSION }, api);
    expect(reply.text).not.toMatch(/\p{Surrogate}/u);
    expect(reply.text.length).toBeLessThanOrEqual(20_000);
    expect(reply.text.endsWith('[Cut at 20000 characters: ask for one task with task_result(task).]')).toBe(true);
  });

  it('gives one finding of a task whose handoff is past the bound, and says so when it cuts that task', async () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({ id: `F${i + 1}`, severity: 'minor', title: `finding ${i + 1}`, detail: 'y'.repeat(1990) }));
    const big = { ...PLAN.tasks[0], handoff: { summary: 'Many findings.', findings, findingCount: 12 } };
    const api = { ...fakeApi(), getSession: vi.fn(async () => ({ ...DETAIL, plan: { ...PLAN, tasks: [big] } as unknown as SessionResponse['plan'] })) };
    const whole = await call('task_result', { workspace: WS, session: SESSION, task: '1' }, api);
    expect(whole.text.endsWith('[Cut at 20000 characters: ask for one finding with task_result(task, finding).]')).toBe(true);
    const one = await call('task_result', { workspace: WS, session: SESSION, task: '1', finding: 'F12' }, api);
    expect(one.text).toContain('finding 12');
    expect(one.text).not.toContain('finding 11');
  });

  it('names a finding the task does not have', async () => {
    const reply = await call('task_result', { workspace: WS, session: SESSION, task: '1', finding: 'F9' });
    expect(reply).toEqual({ text: `Workspace: ${WS}\nNo finding "F9" in task #1. task_result(task) lists them.`, isError: true });
  });
});

describe('a daemon error', () => {
  it('is redacted, cut and echoes the workspace, as every reply', async () => {
    const api = { ...fakeApi(), getSessions: vi.fn(async () => { throw new Error(`GET failed: GITHUB_TOKEN=${TOKEN} ${'x'.repeat(30_000)}`); }) };
    const reply = await call('list_sessions', { workspace: WS }, api);
    expect(reply.isError).toBe(true);
    expect(reply.text.startsWith(`Workspace: ${WS}\nGET failed: `)).toBe(true);
    expect(reply.text).not.toContain(TOKEN);
    expect(reply.text.length).toBeLessThanOrEqual(20_000);
  });
});

describe('how_to_run', () => {
  it('gives the exact command for the person to type, and the other surfaces\' step', async () => {
    const reply = await call('how_to_run', { workspace: WS, session: SESSION });
    expect(reply.text).toContain(`ordewell run --session-id ${SESSION} --workspace ${WS}`);
    expect(reply.text).toContain('/sessions');
    expect(reply.text).toMatch(/desktop app/);
    expect(reply.text).toMatch(/VS Code/);
    expect(reply.text).toMatch(/approves/);
  });

  it('quotes a workspace with a space so the command still pastes', async () => {
    const spaced = path.resolve('/work/my app');
    const reply = await call('how_to_run', { workspace: spaced, session: SESSION });
    expect(reply.text).toContain(`--workspace '${spaced}'`);
  });

  it.skipIf(process.platform === 'win32')('quotes a workspace so a POSIX shell expands nothing in it', async () => {
    const reply = await call('how_to_run', { workspace: "/tmp/price$HOME `echo PWNED` it's", session: SESSION });
    expect(reply.text).toContain(`--workspace '/tmp/price$HOME \`echo PWNED\` it'\\''s'`);
  });

  it('quotes a workspace so PowerShell, Windows\' default shell, expands nothing in it', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const reply = await call('how_to_run', { workspace: "/proj $(Write-Output PWNED) $HOME it's", session: SESSION });
      expect(reply.text).toContain("--workspace '/proj $(Write-Output PWNED) $HOME it''s'");
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe('script and manual tasks, and long goals', () => {
  const session = {
    ...DETAIL,
    plan: {
      status: 'approved',
      tasks: [
        task({ id: 'task-dddd4444', order: 1, title: 'Write the greeting file', type: 'script', script: 'echo hi > hello.txt', status: 'pending', assignedRunner: 'claude-code' }),
        task({ id: 'task-eeee5555', order: 2, title: 'Publish it', type: 'script', commands: [['git', 'add', 'hello.txt'], ['git', 'push']], timeoutMs: 90_000, status: 'pending', assignedRunner: 'claude-code', dependencies: ['task-dddd4444'] }),
        task({
          id: 'task-ffff6666', order: 3, title: 'Tidy the greeting', status: 'pending', assignedRunner: 'codex',
          subtasks: [task({ id: 'task-9999aaaa', order: 1, title: 'Read it by eye', type: 'user', status: 'pending', assignedRunner: 'codex', taskMode: 'build' })],
        }),
      ],
    } as unknown as SessionResponse['plan'],
  };

  it('does not give a script or manual task a runner or model, and shows the commands', async () => {
    const api = { ...fakeApi(), getSession: vi.fn(async () => session) };
    const { text } = await call('plan_result', { workspace: WS, session: SESSION }, api);
    expect(text.split('\n').slice(4)).toEqual([
      '#1 Write the greeting file. Script task: Ordewell runs it, with no runner or model.',
      '    echo hi > hello.txt',
      '',
      '    Time limit: 10 minutes.',
      '#2 Publish it. Script task: Ordewell runs it, with no runner or model. After #1.',
      '    git add hello.txt',
      '    git push',
      '',
      '    Time limit: 90 seconds.',
      "#3 Tidy the greeting. Runner codex, the runner's default model, mode default.",
      '  #3.1 Read it by eye. Manual task: a person does it.',
    ]);
  });

  it('lists a multi-line goal on one line', async () => {
    const api = { ...fakeApi(), getSessions: vi.fn(async () => [{ ...LISTED[0], goal: 'Add login\n\n- email and password' }]) };
    const { text } = await call('list_sessions', { workspace: WS }, api);
    expect(text).toContain('Goal: Add login - email and password');
    expect(text.split('\n')).toHaveLength(3);
  });

  it('redacts secrets before truncating a long goal in list_sessions', async () => {
    // The token starts 20 characters before the preview's cut: cutting first
    // would leave a fragment too short to be recognised as a token.
    const goal = `${'word '.repeat(40).slice(0, 178)} ${TOKEN} trailing text`;
    const api = { ...fakeApi(), getSessions: vi.fn(async () => [{ ...LISTED[0], goal }]) };
    const { text } = await call('list_sessions', { workspace: WS }, api);
    expect(text).not.toContain('ghp_');
    expect(text).toContain('[REDACTED');
    expect(text).toMatch(/…$/);
    expect(text.split('\n')).toHaveLength(3);
  });
});
