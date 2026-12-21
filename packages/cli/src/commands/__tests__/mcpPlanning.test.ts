import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonRefusal, HEADLESS_CLI_COMMANDS, RUNNER_PLAN_REFUSAL, describePlannerNotReady, type CallerProcess, type PlannerNotReady, type RunnersResponse, type SessionListEntry, type SessionResponse } from '@ordewell/core';
import { MCP_PROMPTS, MCP_TOOLS, type McpSurfaceApi, type McpSurfaceContext } from '../mcp';

/** ADR-0083: start_plan and plan_status, the tools that start and follow planning, and the prompts. */

const WS = path.resolve('/work/app');
const SESSION = 'session-1764800000000-ab12cd';

const RUNNERS = { runners: [{ id: 'claude-code', enabled: true }, { id: 'codex', enabled: true }, { id: 'opencode', enabled: false }] } as unknown as RunnersResponse;

const LISTED: SessionListEntry[] = [
  { id: SESSION, goal: 'Add a CSV export', runners: ['claude-code'], taskCount: 0, status: 'draft', createdAt: '2026-12-04T09:30:00.000Z', updatedAt: '2026-12-04T09:30:00.000Z' },
];

const GOAL = { role: 'user', content: 'Add a CSV export', timestamp: '2026-12-04T09:30:00.000Z' };

function session(fields: { history?: object[]; live?: boolean; tasks?: object[]; research?: number }): SessionResponse {
  return {
    meta: LISTED[0],
    plan: { status: 'draft', tasks: fields.tasks ?? [] } as unknown as SessionResponse['plan'],
    conversation: {
      conversationHistory: (fields.history ?? [GOAL]) as NonNullable<SessionResponse['conversation']>['conversationHistory'],
      researchLog: Array.from({ length: fields.research ?? 0 }, () => ({})) as NonNullable<SessionResponse['conversation']>['researchLog'],
    },
    ...(fields.live ? { plannerTurnId: 'turn-1' } : {}),
  };
}

const PLANNED = session({
  history: [
    GOAL,
    { role: 'assistant', content: 'Plan generated with 1 task.', timestamp: '2026-12-04T09:34:00.000Z', kind: 'plan_generated' },
    { role: 'assistant', content: 'One task: the exporter, on Claude Code.', timestamp: '2026-12-04T09:34:01.000Z' },
  ],
  tasks: [{ id: 'task-aaaa1111', order: 1, title: 'Write the exporter', description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'acceptEdits' }],
});

function fakeApi(sessions: SessionResponse[] = [PLANNED]) {
  const api = {
    reads: 0,
    getSessions: vi.fn(async () => LISTED),
    getSession: vi.fn(async () => sessions[Math.min(api.reads++, sessions.length - 1)]),
    getRunners: vi.fn(async () => RUNNERS),
    startUnattendedPlanning: vi.fn(async (sessionId: string, _goal: string, _runners: string[] | undefined, _workspace: string, _ancestry: CallerProcess[]) => ({ sessionId })),
  };
  return api satisfies McpSurfaceApi;
}

function context(api: McpSurfaceApi, fields: Partial<McpSurfaceContext> = {}): McpSurfaceContext {
  return { api: async () => api, insideRun: false, ancestry: async () => [{ pid: 600, pgid: 600 }, { pid: 1, pgid: 1 }], pollMs: 1_000, ...fields };
}

async function call(name: string, args: Record<string, unknown>, ctx: McpSurfaceContext, signal = new AbortController().signal) {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.call(ctx, args, { signal });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the listing', () => {
  it('serves start_plan as the one tool that changes anything, and never destructively', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual(['start_plan', 'plan_status', 'list_sessions', 'plan_result', 'run_status', 'task_result', 'how_to_run']);
    const start = MCP_TOOLS.find((t) => t.name === 'start_plan')!;
    expect(start.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(start.description).toMatch(/only when the user asks/);
    expect(start.inputSchema.required).toEqual(['workspace', 'goal']);
    expect(MCP_TOOLS.find((t) => t.name === 'plan_status')!.annotations).toEqual({ readOnlyHint: true });
    expect(MCP_TOOLS.find((t) => t.name === 'plan_status')!.inputSchema.properties).toMatchObject({ wait_seconds: { type: 'number', minimum: 0, maximum: 45 } });
  });

  it('offers the plan and status prompts', () => {
    expect(MCP_PROMPTS.map((p) => p.name)).toEqual(['plan', 'status']);
    const plan = MCP_PROMPTS[0].messages({ goal: 'Add a CSV export', workspace: WS });
    expect(plan.join('\n')).toContain('Add a CSV export');
    expect(plan.join('\n')).toContain(`start_plan`);
    expect(plan.join('\n')).toContain(WS);
    expect(MCP_PROMPTS[1].messages({}).join('\n')).toContain('list_sessions');
  });
});

describe('start_plan', () => {
  it('starts planning and answers with the session id at once, sending the caller\'s ancestry', async () => {
    const api = fakeApi();
    const reply = await call('start_plan', { workspace: WS, goal: 'Add a CSV export' }, context(api));
    expect(reply.isError).toBeUndefined();
    const [sessionId, goal, runners, workspace, ancestry] = api.startUnattendedPlanning.mock.calls[0];
    expect(sessionId).toMatch(/^session-[0-9a-z-]+$/);
    expect([goal, runners, workspace, ancestry]).toEqual(['Add a CSV export', ['claude-code', 'codex'], WS, [{ pid: 600, pgid: 600 }, { pid: 1, pgid: 1 }]]);
    const lines = reply.text.split('\n');
    expect(lines[0]).toBe(`Workspace: ${WS}`);
    expect(lines[1]).toBe(`Session: ${sessionId}`);
    expect(reply.text).toContain('plan_status');
  });

  it('passes the runners asked for, refusing one that is off in the CLI\'s words', async () => {
    const api = fakeApi();
    await call('start_plan', { workspace: WS, goal: 'g', runners: ['codex'] }, context(api));
    expect(api.startUnattendedPlanning.mock.calls[0][2]).toEqual(['codex']);
    const off = await call('start_plan', { workspace: WS, goal: 'g', runners: ['opencode'] }, context(api));
    expect(off).toEqual({ text: `Workspace: ${WS}\nopencode is installed but not enabled. Enable it with: ordewell runners opencode on`, isError: true });
  });

  it('refuses when no runner is enabled, as `ordewell plan` does', async () => {
    const api = { ...fakeApi(), getRunners: vi.fn(async () => ({ runners: [{ id: 'codex', enabled: false }] }) as unknown as RunnersResponse) };
    const reply = await call('start_plan', { workspace: WS, goal: 'g' }, context(api));
    expect(reply).toEqual({ text: `Workspace: ${WS}\nNo runner is enabled.\nInstalled: codex. Enable it with: ordewell runners codex on`, isError: true });
    expect(api.startUnattendedPlanning).not.toHaveBeenCalled();
  });

  it('refuses a signed-out planner in the CLI\'s words, not the terminal UI\'s', async () => {
    const api = fakeApi();
    const reason: PlannerNotReady = { code: 'signed_out', provider: 'claude-code', label: 'Claude Code', runner: 'claude-code', signIn: { runner: 'claude-code', label: 'Claude Code', login: ['claude', '/login'] } };
    api.startUnattendedPlanning.mockRejectedValueOnce(new DaemonRefusal('signed out', 409, { code: 'planner_not_ready', plannerNotReady: reason }));
    const reply = await call('start_plan', { workspace: WS, goal: 'g' }, context(api));
    expect(reply).toEqual({ text: `Workspace: ${WS}\n${describePlannerNotReady(reason, HEADLESS_CLI_COMMANDS)}`, isError: true });
  });

  it('refuses inside an Ordewell run, before the daemon, pointing to delegation', async () => {
    const api = fakeApi();
    const reply = await call('start_plan', { workspace: WS, goal: 'g' }, context(api, { insideRun: true }));
    expect(reply).toEqual({ text: `Workspace: ${WS}\n${RUNNER_PLAN_REFUSAL}`, isError: true });
    expect(reply.text).toContain('ADR-0055');
    expect(api.getRunners).not.toHaveBeenCalled();
    expect(api.startUnattendedPlanning).not.toHaveBeenCalled();
    // The read tools stay.
    expect((await call('list_sessions', { workspace: WS }, context(api, { insideRun: true }))).isError).toBeUndefined();
  });

  it('refuses where it cannot read its own ancestry, outside Windows, before the daemon', async () => {
    const api = fakeApi();
    const reply = await call('start_plan', { workspace: WS, goal: 'g' }, context(api, { ancestry: async () => [], platform: 'linux' }));
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('start_plan could not read this process\'s ancestors with `ps`');
    expect(api.startUnattendedPlanning).not.toHaveBeenCalled();
  });

  it('starts on Windows, where no ancestry is read', async () => {
    const api = fakeApi();
    const reply = await call('start_plan', { workspace: WS, goal: 'g' }, context(api, { ancestry: async () => [], platform: 'win32' }));
    expect(reply.isError).toBeFalsy();
    expect(api.startUnattendedPlanning).toHaveBeenCalled();
  });

  it('says the daemon\'s refusal of a caller a runner leads', async () => {
    const api = fakeApi();
    api.startUnattendedPlanning.mockRejectedValueOnce(new DaemonRefusal(RUNNER_PLAN_REFUSAL, 403, { code: 'refused' }));
    expect(await call('start_plan', { workspace: WS, goal: 'g' }, context(api))).toEqual({ text: `Workspace: ${WS}\n${RUNNER_PLAN_REFUSAL}`, isError: true });
  });
});

describe('the descriptions', () => {
  const described = (name: string) => MCP_TOOLS.find((t) => t.name === name)!.description;

  it('says where a planner question is answered, and that no tool stops a planning', () => {
    expect(described('plan_status')).toMatch(/cannot answer a question or stop a planning/i);
    expect(described('plan_status')).toMatch(/TUI, desktop app or VS Code/);
  });

  it('sends each neighbour to the tool that has what it lacks', () => {
    expect(described('plan_status')).toContain('plan_result');
    expect(described('plan_result')).toMatch(/run_status.*task_result|task_result.*run_status/);
    expect(described('run_status')).toContain('plan_result');
    expect(described('run_status')).toContain('task_result');
    expect(described('task_result')).toContain('run_status');
    expect(described('list_sessions')).toMatch(/session id/);
    expect(described('how_to_run')).toMatch(/no tool here runs or approves a plan/i);
  });
});

describe('plan_status', () => {
  it('returns the committed plan with what to do next', async () => {
    const reply = await call('plan_status', { workspace: WS, session: SESSION }, context(fakeApi()));
    expect(reply.text.split('\n')).toEqual([
      `Workspace: ${WS}`,
      `Session: ${SESSION} (draft)`,
      'Planning finished: the plan is ready.',
      'Tasks:',
      '#1 Write the exporter. Runner claude-code, the runner\'s default model, mode acceptEdits.',
      'The planner said: One task: the exporter, on Claude Code.',
      'Nothing runs until the person runs it; how_to_run says how.',
    ]);
  });

  it('returns the planner\'s question when it answered without a plan', async () => {
    const asked = session({ history: [GOAL, { role: 'assistant', content: 'Which date format?', timestamp: '2026-12-04T09:31:00.000Z' }] });
    const reply = await call('plan_status', { workspace: WS, session: SESSION }, context(fakeApi([asked])));
    const lines = reply.text.split('\n');
    expect(lines.slice(0, 4)).toEqual([`Workspace: ${WS}`, `Session: ${SESSION} (draft)`, 'The planner answered without a plan:', 'Which date format?']);
    expect(lines.slice(4)).toEqual([
      'plan_status cannot answer it, and no tool here can: the person answers it, not you.',
      `Tell the person: run \`ordewell\` in ${WS}, type /sessions, pick ${SESSION} and reply in the chat. The desktop app and VS Code answer it in the same session.`,
      'Then call plan_status again: it follows the planning from there.',
    ]);
  });

  it('says a planning that failed', async () => {
    const failed = session({ history: [GOAL, { role: 'assistant', content: 'claude exited with code 1', timestamp: '2026-12-04T09:31:00.000Z', kind: 'error' }] });
    const reply = await call('plan_status', { workspace: WS, session: SESSION }, context(fakeApi([failed])));
    expect(reply.text.split('\n').slice(2)).toEqual(['Planning failed: claude exited with code 1']);
  });

  it('waits while the planner works, and answers once its turn ends', async () => {
    vi.useFakeTimers();
    const api = fakeApi([session({ live: true, research: 2 }), session({ live: true, research: 3 }), PLANNED]);
    const reply = call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 30 }, context(api));
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await reply).text).toContain('Planning finished');
    expect(api.getSession).toHaveBeenCalledTimes(3);
  });

  it('answers within its cap, 45 seconds at most, with how far the planner got', async () => {
    vi.useFakeTimers();
    const api = fakeApi([session({ live: true, research: 4 })]);
    let settled = false;
    const reply = call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 600 }, context(api)).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);
    expect((await reply).text.split('\n').slice(2)).toEqual(['Still planning: 4 research steps so far.', 'Call plan_status again to keep waiting.']);
  });

  it('stops waiting when the client cancels the call', async () => {
    vi.useFakeTimers();
    const api = fakeApi([session({ live: true })]);
    const cancel = new AbortController();
    const reply = call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 45 }, context(api), cancel.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    cancel.abort();
    await vi.advanceTimersByTimeAsync(0);
    const reads = api.getSession.mock.calls.length;
    expect((await reply).text).toContain('Still planning');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.getSession).toHaveBeenCalledTimes(reads);
  });

  it('says a first turn that ended with no answer, as a daemon restart leaves it, instead of waiting forever', async () => {
    const cut = session({ history: [GOAL] });
    const reply = await call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 30 }, context(fakeApi([cut])));
    const lines = reply.text.split('\n').slice(2);
    expect(lines[0]).toBe('The planning stopped before the planner answered: the daemon was restarted or the turn was stopped.');
    expect(reply.text).not.toContain('Still planning');
  });

  it('returns a plan made in one shot, with no dialogue, as finished', async () => {
    const oneShot = session({ history: [], tasks: (PLANNED.plan as unknown as { tasks: object[] }).tasks });
    const reply = await call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 30 }, context(fakeApi([oneShot])));
    expect(reply.text).toContain('Planning finished: the plan is ready.');
  });

  it('counts its cap from the call, the daemon\'s start included', async () => {
    vi.useFakeTimers();
    const api = fakeApi([session({ live: true })]);
    const slow = context(api, { api: () => new Promise((resolve) => { setTimeout(() => resolve(api), 1_500); }) });
    let settled = false;
    const reply = call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 2 }, slow).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(true);
    expect((await reply).text).toContain('Still planning');
  });

  it('reads at once with no wait', async () => {
    const api = fakeApi([session({ live: true })]);
    const reply = await call('plan_status', { workspace: WS, session: SESSION, wait_seconds: 0 }, context(api));
    expect(reply.text).toContain('Still planning: 0 research steps so far.');
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });
});
