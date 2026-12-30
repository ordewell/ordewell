import { describe, it, expect, vi } from 'vitest';
import http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApiClient } from '../../apiClient';

interface RecordedBody {
  assignedModel?: { modelId?: string; thinkingEffort?: string | null };
  thinkingEffort?: string | null;
  [key: string]: unknown;
}
interface Recorded { method: string; url: string; body: RecordedBody }

const PLAN = {
  tasks: [
    { id: 'task-1', order: 1, title: 'Research', type: 'ai', status: 'completed', dependencies: [], assignedRunner: 'claude-code', taskMode: 'plan', assignedModel: null },
    { id: 'task-2', order: 2, title: 'Implement', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'claude-code', taskMode: 'build', assignedModel: { modelId: 'sonnet', modelLabel: 'Sonnet', thinkingEffort: 'high', availableVariants: ['high'] } },
    { id: 'task-3', order: 3, title: 'Sign off', type: 'user', status: 'pending', dependencies: ['task-2'], assignedRunner: '', taskMode: '', assignedModel: null },
  ],
};

const CATALOG = {
  models: [
    { modelId: 'sonnet', modelLabel: 'Sonnet', variants: [{ id: 'high', label: 'High' }] },
    { modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex' },
    { modelId: 'haiku', modelLabel: 'Haiku', variants: [{ id: 'low', label: 'Low' }] },
  ],
  modelsByRunner: { 'claude-code': [{ modelId: 'sonnet' }, { modelId: 'haiku' }], codex: [{ modelId: 'gpt-5-codex' }] },
  modesByRunner: { 'claude-code': [{ id: 'build', label: 'Build' }, { id: 'plan', label: 'Plan' }] },
  providers: [],
  orchestratorModels: [],
};

async function fakeDaemon(plan: Record<string, unknown> = PLAN, { codexOffIn }: { codexOffIn?: string } = {}): Promise<{ port: number; close: () => void; sent: Recorded[] }> {
  const sent: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method !== 'GET') sent.push({ method: req.method!, url: req.url!, body });
      const json = (data: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.url?.startsWith('/api/models')) return json(CATALOG);
      if (req.url?.startsWith('/api/runners')) {
        const named = new URL(req.url, 'http://127.0.0.1').searchParams.get('sessionId');
        return json({ runners: [{ id: 'claude-code', name: 'Claude Code', enabled: true }, { id: 'codex', name: 'Codex', enabled: !codexOffIn || named !== codexOffIn }], headless: false, orchestratorModel: '' });
      }
      if (req.url?.includes('/api/sessions/')) {
        return json({ meta: { id: 'session-1', goal: 'g', runners: [], taskCount: 3, status: 'planned', createdAt: '', updatedAt: '' }, plan });
      }
      return json({ ok: true });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { port: typeof addr === 'object' && addr ? addr.port : 0, close: () => server.close(), sent };
}

async function capture(fn: () => Promise<void>) {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(String(m)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((m: string) => { errs.push(String(m)); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
  let exitCode: number | null = null;
  try {
    await fn();
  } catch (e) {
    const match = ((e as Error).message || '').match(/^exit:(\d+)$/);
    if (match) exitCode = Number(match[1]);
    else throw e;
  }
  logSpy.mockRestore();
  errSpy.mockRestore();
  exitSpy.mockRestore();
  return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
}

const SESSION = ['--session-id', 'session-1'];
const updates = (sent: Recorded[]) => sent.filter((r) => r.method === 'PUT');

describe('a task number the plan does not have', () => {
  it.each([
    ['task-model', ['99', 'gpt-5']],
    ['task-runner', ['99', 'codex']],
  ])('%s says where to find the task numbers', async (command, args) => {
    const d = await fakeDaemon();
    const { handleTaskModel, handleTaskRunner } = await import('../task-assign');
    const handle = command === 'task-model' ? handleTaskModel : handleTaskRunner;
    const { stderr, exitCode } = await capture(() => handle([...SESSION, ...args], new ApiClient(d.port)));
    expect(stderr.split('\n')).toEqual(['Task not found: "99"', 'Run ordewell status --session-id session-1 to see the task numbers, ids and titles.']);
    expect(exitCode).toBe(1);
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });
});

describe('ordewell task-runner', () => {
  it('sends only the runner, leaving the retarget to the daemon', async () => {
    const d = await fakeDaemon();
    const { handleTaskRunner } = await import('../task-assign');
    await capture(() => handleTaskRunner([...SESSION, '2', 'codex'], new ApiClient(d.port)));
    expect(updates(d.sent)).toHaveLength(1);
    expect(updates(d.sent)[0].body).toEqual({ assignedRunner: 'codex' });
    d.close();
  });

  it('refuses a manual task, which runs on no executor', async () => {
    const d = await fakeDaemon();
    const { handleTaskRunner } = await import('../task-assign');
    const { stderr, exitCode } = await capture(() => handleTaskRunner([...SESSION, '3', 'codex'], new ApiClient(d.port)));
    expect(stderr).toContain('Manual tasks');
    expect(exitCode).toBe(1);
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });

  it('marks the runners the session has off, not the default\'s', async () => {
    const d = await fakeDaemon(PLAN, { codexOffIn: 'session-1' });
    const { handleTaskRunner } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskRunner([...SESSION, '2'], new ApiClient(d.port)));
    expect(stdout).toContain('Codex  (not enabled for planning)');
    d.close();
  });

  it('lists the runners when none is given', async () => {
    const d = await fakeDaemon();
    const { handleTaskRunner } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskRunner([...SESSION, '2'], new ApiClient(d.port)));
    expect(stdout).toContain('* claude-code');
    expect(stdout).toContain('codex');
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });
});

describe('ordewell task-model', () => {
  // #483: a model the task's runner does not list is the user's to assign; the runner validates last (ADR-0043).
  it("assigns a model the task's runner does not list, as typed", async () => {
    const d = await fakeDaemon();
    const { handleTaskModel } = await import('../task-assign');
    const { exitCode } = await capture(() => handleTaskModel([...SESSION, '2', 'gpt-5-codex'], new ApiClient(d.port)));
    expect(exitCode).toBeNull();
    expect(updates(d.sent)[0].body.assignedModel).toMatchObject({ modelId: 'gpt-5-codex', modelLabel: 'gpt-5-codex' });
    d.close();
  });

  // A provider runner starts only <provider>:<model>; a bare `ep-` id would be refused when the task starts.
  it('joins a bare id to the provider runner of the task', async () => {
    const plan = { tasks: [{ ...PLAN.tasks[1], assignedRunner: 'doubao', assignedModel: null }] };
    const d = await fakeDaemon(plan);
    const { handleTaskModel } = await import('../task-assign');
    const { exitCode } = await capture(() => handleTaskModel([...SESSION, '2', 'ep-20260101-abc'], new ApiClient(d.port)));
    expect(exitCode).toBeNull();
    expect(updates(d.sent)[0].body.assignedModel).toMatchObject({ modelId: 'doubao:ep-20260101-abc' });
    d.close();
  });

  it('carries a still-supported effort across a model change', async () => {
    const d = await fakeDaemon();
    const { handleTaskModel } = await import('../task-assign');
    await capture(() => handleTaskModel([...SESSION, '2', 'sonnet'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body.assignedModel).toMatchObject({ modelId: 'sonnet', thinkingEffort: 'high' });
    d.close();
  });
});

describe('ordewell task-model and the effort', () => {
  // One rule with core's: the effort moves to the new model's nearest level, and the CLI says so.
  it('carries an effort the new model lacks to its nearest level, and says where it went', async () => {
    const d = await fakeDaemon();
    const { handleTaskModel } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskModel([...SESSION, '2', 'haiku'], new ApiClient(d.port)));
    d.close();
    expect(d.sent.at(-1)?.body.assignedModel).toMatchObject({ modelId: 'haiku', thinkingEffort: 'low' });
    expect(stdout).toContain('Haiku does not expose "high", so the effort is now "low", its nearest level.');
  });
});

describe('ordewell task-effort', () => {
  it('clears the effort on "default"', async () => {
    const d = await fakeDaemon();
    const { handleTaskEffort } = await import('../task-assign');
    await capture(() => handleTaskEffort([...SESSION, '2', 'default'], new ApiClient(d.port)));
    // `null`, not absent: JSON drops undefined, and the stale persisted
    // top-level effort has to be cleared explicitly.
    expect(updates(d.sent)[0].body).not.toHaveProperty('thinkingEffort');
    expect(updates(d.sent)[0].body.assignedModel?.thinkingEffort).toBeUndefined();
    d.close();
  });

  it('rejects a level the assigned model does not expose', async () => {
    const d = await fakeDaemon();
    const { handleTaskEffort } = await import('../task-assign');
    const { stderr, exitCode } = await capture(() => handleTaskEffort([...SESSION, '2', 'ultra'], new ApiClient(d.port)));
    expect(stderr).toContain('Unknown effort: ultra');
    expect(exitCode).toBe(1);
    d.close();
  });
});

describe('ordewell task-mode', () => {
  it("accepts a mode the task's runner declares", async () => {
    const d = await fakeDaemon();
    const { handleTaskMode } = await import('../task-assign');
    await capture(() => handleTaskMode([...SESSION, '2', 'plan'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ taskMode: 'plan' });
    d.close();
  });

  it('rejects a mode that runner does not declare', async () => {
    const d = await fakeDaemon();
    const { handleTaskMode } = await import('../task-assign');
    const { stderr, exitCode } = await capture(() => handleTaskMode([...SESSION, '2', 'yolo'], new ApiClient(d.port)));
    expect(stderr).toContain('Unknown mode "yolo" for claude-code');
    expect(exitCode).toBe(1);
    d.close();
  });
});

describe('ordewell task-deps', () => {
  it('sets a subtask dependency using dotted references', async () => {
    const d = await fakeDaemon({ ...PLAN, tasks: [
      PLAN.tasks[0], { ...PLAN.tasks[1], subtasks: [
        { ...PLAN.tasks[1], id: 'child-a', order: 1 },
        { ...PLAN.tasks[1], id: 'child-b', order: 2 },
      ] },
    ] });
    try {
      const { handleTaskDeps } = await import('../task-assign');
      const result = await capture(() => handleTaskDeps([...SESSION, '2.2', '2.1'], new ApiClient(d.port)));

      expect(result).toMatchObject({ exitCode: null, stderr: '' });
      expect(updates(d.sent)).toEqual([expect.objectContaining({
        url: expect.stringContaining('/tasks/child-b'), body: { dependencies: ['child-a'] },
      })]);
    } finally { d.close(); }
  });

  it('accepts order numbers and resolves them to ids', async () => {
    const d = await fakeDaemon();
    const { handleTaskDeps } = await import('../task-assign');
    await capture(() => handleTaskDeps([...SESSION, '3', '1,2'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ dependencies: ['task-1', 'task-2'] });
    d.close();
  });

  it('clears dependencies on "none"', async () => {
    const d = await fakeDaemon();
    const { handleTaskDeps } = await import('../task-assign');
    await capture(() => handleTaskDeps([...SESSION, '3', 'none'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ dependencies: [] });
    d.close();
  });

  it('refuses a dependency cycle, naming both tasks', async () => {
    const d = await fakeDaemon();
    const { handleTaskDeps } = await import('../task-assign');
    const { stderr, exitCode } = await capture(() => handleTaskDeps([...SESSION, '2', '3'], new ApiClient(d.port)));
    expect(stderr).toContain('Dependency cycle');
    expect(stderr).toContain('Sign off');
    expect(exitCode).toBe(1);
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });

  it('lists only the earlier tasks when no value is given', async () => {
    const d = await fakeDaemon();
    const { handleTaskDeps } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskDeps([...SESSION, '3'], new ApiClient(d.port)));
    expect(stdout).toContain('#1 Research');
    expect(stdout).toContain('* task-2');
    // The task itself names the header, but must never be offered as its own
    // candidate — the header line is the only place its id may appear.
    expect(stdout.split('\n').filter((l) => l.includes('task-3'))).toEqual([]);
    d.close();
  });

  it('lists a dependency it holds outside the earlier tasks too, since a value replaces the whole list', async () => {
    const d = await fakeDaemon({ ...PLAN, tasks: [
      PLAN.tasks[0],
      { ...PLAN.tasks[1], subtasks: [{ ...PLAN.tasks[1], id: 'child-a', order: 1, title: 'Draft' }] },
      { ...PLAN.tasks[2], dependencies: ['child-a'] },
    ] });
    try {
      const { handleTaskDeps } = await import('../task-assign');
      const { stdout } = await capture(() => handleTaskDeps([...SESSION, '3'], new ApiClient(d.port)));
      expect(stdout).toContain('* child-a  #2.1 Draft');
    } finally { d.close(); }
  });
});

describe('ordewell task-ops (ADR-0020)', () => {
  it('flips an AI task to ops and back', async () => {
    const d = await fakeDaemon();
    const { handleTaskOps } = await import('../task-assign');
    const on = await capture(() => handleTaskOps([...SESSION, '2', 'on'], new ApiClient(d.port)));
    await capture(() => handleTaskOps([...SESSION, '2', 'off'], new ApiClient(d.port)));
    expect(updates(d.sent).map((r) => r.body)).toEqual([{ ops: true }, { ops: false }]);
    expect(on.stdout).toContain('is an ops task');
    d.close();
  });

  it('refuses a manual task and a value that is not on or off', async () => {
    const d = await fakeDaemon();
    const { handleTaskOps } = await import('../task-assign');
    const manual = await capture(() => handleTaskOps([...SESSION, '3', 'on'], new ApiClient(d.port)));
    const garbled = await capture(() => handleTaskOps([...SESSION, '2', 'maybe'], new ApiClient(d.port)));
    expect(manual.stderr).toContain('Only an AI task');
    expect(garbled.stderr).toContain('Usage: ordewell task-ops');
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });

  it('says what the task is when no value is given', async () => {
    const d = await fakeDaemon();
    const { handleTaskOps } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskOps([...SESSION, '2'], new ApiClient(d.port)));
    expect(stdout).toContain('a change task');
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });
});

describe('ordewell task-skills', () => {
  function workspaceWithSkill(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-skills-'));
    const skillDir = path.join(dir, '.ordewell', 'skills', 'zz-house-style');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: zz-house-style\ndescription: House style\napplies-to: task\nuser-invocable: false\n---\nBody\n');
    return dir;
  }

  it('lists unresolved attached names even with no task skills in the workspace', async () => {
    const d = await fakeDaemon({ tasks: PLAN.tasks.map((t) => ({ ...t, skills: ['zz-not-created'] })) });
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'task-skills-empty-'));
    try {
      const { handleTaskSkills } = await import('../task-assign');
      const { stdout } = await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2'], new ApiClient(d.port)));
      expect(stdout).toContain('* zz-not-created (not found)');
      expect(updates(d.sent)).toEqual([]);
    } finally {
      d.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('lowercases and deduplicates names before lookup', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    try {
      const { handleTaskSkills } = await import('../task-assign');
      await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'ZZ-HOUSE-STYLE,zz-house-style'], new ApiClient(d.port)));
      expect(updates(d.sent)[0]?.body).toEqual({ skills: ['zz-house-style'] });
    } finally {
      d.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('keeps every unquoted skill name after the task id', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    fs.mkdirSync(path.join(ws, '.ordewell', 'skills', 'zz-other'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.ordewell', 'skills', 'zz-other', 'SKILL.md'), '---\nname: zz-other\ndescription: Other\napplies-to: task\n---\nBody\n');
    const { handleTaskSkills } = await import('../task-assign');
    await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'zz-other', 'zz-house-style'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ skills: ['zz-other', 'zz-house-style'] });
  });

  it('attaches a task skill, user-only ones included', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    const { handleTaskSkills } = await import('../task-assign');
    await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'zz-house-style'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ skills: ['zz-house-style'] });
    d.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('takes names split by commas or spaces alike, as the TUI does', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    const second = path.join(ws, '.ordewell', 'skills', 'zz-other');
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(second, 'SKILL.md'), '---\nname: zz-other\ndescription: Other\napplies-to: task\n---\nBody\n');
    const { handleTaskSkills } = await import('../task-assign');
    await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'zz-house-style zz-other,zz-house-style'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ skills: ['zz-house-style', 'zz-other'] });
    d.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('clears on "none"', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    const { handleTaskSkills } = await import('../task-assign');
    await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'none'], new ApiClient(d.port)));
    expect(updates(d.sent)[0].body).toEqual({ skills: [] });
    d.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  it('refuses a name that is not a task skill', async () => {
    const d = await fakeDaemon();
    const ws = workspaceWithSkill();
    const { handleTaskSkills } = await import('../task-assign');
    const { stderr, exitCode } = await capture(() => handleTaskSkills([...SESSION, '--workspace', ws, '2', 'nope'], new ApiClient(d.port)));
    expect(stderr).toContain('No task skill named "nope"');
    expect(exitCode).toBe(1);
    expect(updates(d.sent)).toEqual([]);
    d.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });
});

describe('ordewell task labels on a subtask', () => {
  const NESTED = {
    tasks: [
      {
        id: 'parent-1', order: 1, title: 'Parent', type: 'ai', status: 'pending', dependencies: [],
        assignedRunner: 'claude-code', taskMode: 'build', assignedModel: null,
        subtasks: [{ id: 'sub-1', order: 1, title: 'Sub A', type: 'ai', status: 'pending', dependencies: [] }],
      },
    ],
  };

  it('names a subtask by its dotted reference, not its parent-scoped order', async () => {
    const d = await fakeDaemon(NESTED);
    const { handleTaskRunner } = await import('../task-assign');
    const { stdout } = await capture(() => handleTaskRunner([...SESSION, 'sub-1'], new ApiClient(d.port)));
    expect(stdout).toContain('Runner · #1.1 Sub A');
    d.close();
  });
});

describe('ordewell task-model, task-effort, task-mode and task-runner on a task with no runner', () => {
  // The plan stores a runner for every task it holds, whatever its type.
  const NON_AI = {
    tasks: [
      { id: 'task-script', order: 1, title: 'Push', type: 'script', status: 'pending', dependencies: [], assignedRunner: 'claude-code', commands: [['git', 'push']] },
      { id: 'task-manual', order: 2, title: 'Sign off', type: 'user', status: 'pending', dependencies: [], assignedRunner: 'claude-code' },
    ],
  };

  it.each([
    ['handleTaskModel', 'task-script', ['sonnet'], 'A script task runs no model'],
    ['handleTaskModel', 'task-manual', ['sonnet'], 'Manual tasks do not run an executor'],
    ['handleTaskModel', 'task-script', [], 'A script task runs no model'],
    ['handleTaskMode', 'task-script', ['build'], 'A script task runs no model'],
    ['handleTaskMode', 'task-manual', [], 'Manual tasks do not run an executor'],
    ['handleTaskEffort', 'task-script', ['high'], 'A script task runs no model'],
    ['handleTaskEffort', 'task-manual', ['high'], 'Manual tasks do not run an executor'],
    ['handleTaskRunner', 'task-script', ['codex'], 'A script task runs no model'],
  ] as const)('%s on %s %j is refused, naming no runner and sending nothing', async (handler, id, rest, message) => {
    const d = await fakeDaemon(NON_AI);
    const commands = await import('../task-assign');
    const { stdout, stderr, exitCode } = await capture(() => commands[handler]([...SESSION, id, ...rest], new ApiClient(d.port)));
    expect(stderr).toContain(message);
    expect(`${stdout}${stderr}`).not.toContain('claude-code');
    expect(exitCode).toBe(1);
    expect(updates(d.sent)).toEqual([]);
    d.close();
  });
});

describe('the task editors by task type', () => {
  const MODEL = { modelId: 'sonnet', modelLabel: 'Sonnet', thinkingEffort: 'high', availableVariants: ['high'] };
  const MIXED = {
    tasks: [
      { id: 'task-ai', order: 1, title: 'Implement', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'claude-code', taskMode: 'build', assignedModel: MODEL,
        subtasks: [{ id: 'task-sub', order: 1, title: 'Part', type: 'ai', status: 'pending', dependencies: [] }] },
      { id: 'task-script', order: 2, title: 'Push', type: 'script', status: 'pending', dependencies: [], assignedRunner: 'claude-code', commands: [['git', 'push']] },
      { id: 'task-manual', order: 3, title: 'Sign off', type: 'user', status: 'pending', dependencies: [], assignedRunner: 'claude-code' },
      { id: 'task-delegated', order: 4, title: 'Move the API', type: 'delegated', status: 'pending', dependencies: [], goal: 'The API serves v2', assignedRunner: 'claude-code', assignedModel: MODEL },
      { id: 'task-ops', order: 5, title: 'Deploy', type: 'ai', status: 'pending', dependencies: [], assignedRunner: 'claude-code', ops: true },
    ],
  };
  type Handler = 'handleTaskRunner' | 'handleTaskModel' | 'handleTaskEffort' | 'handleTaskMode' | 'handleTaskSkills' | 'handleTaskOps';

  async function edit(handler: Handler, args: string[]) {
    const d = await fakeDaemon(MIXED);
    try {
      const commands = await import('../task-assign');
      const out = await capture(() => commands[handler]([...SESSION, ...args], new ApiClient(d.port)));
      return { ...out, sent: updates(d.sent).map((r) => r.body) };
    } finally { d.close(); }
  }

  it.each<[Handler, string[], Record<string, unknown>, string]>([
    ['handleTaskRunner', ['1', 'codex'], { assignedRunner: 'codex' }, 'Task #1 runner set to codex: its model, effort and mode were re-picked for it.'],
    ['handleTaskModel', ['1', 'sonnet'], { assignedModel: MODEL }, 'Task #1 model set to Sonnet.'],
    ['handleTaskEffort', ['1', 'high'], { assignedModel: MODEL }, 'Task #1 thinking effort set to high.'],
    ['handleTaskMode', ['1', 'plan'], { taskMode: 'plan' }, 'Task #1 mode set to Plan.'],
    ['handleTaskSkills', ['1', 'none'], { skills: [] }, 'Task #1 has no skills attached.'],
    ['handleTaskOps', ['5', 'on'], { ops: true }, 'Task #5 is an ops task: it runs in your checkout once the work it depends on is merged.'],
    ['handleTaskOps', ['1', 'off'], { ops: false }, 'Task #1 is a change task: it runs in its own worktree.'],
    // A subplanner has a model and an effort of its own to set; the daemon takes no runner for it by hand.
    ['handleTaskModel', ['4', 'sonnet'], { assignedModel: MODEL }, 'Task #4 model set to Sonnet.'],
    ['handleTaskEffort', ['4', 'high'], { assignedModel: MODEL }, 'Task #4 thinking effort set to high.'],
    ['handleTaskMode', ['4', 'plan'], { taskMode: 'plan' }, 'Task #4 mode set to Plan.'],
    ['handleTaskSkills', ['4', 'none'], { skills: [] }, 'Task #4 has no skills attached.'],
  ])('%s %j sends one change and says it', async (handler, args, body, line) => {
    expect(await edit(handler, args)).toEqual({ stdout: line, stderr: '', exitCode: null, sent: [body] });
  });

  it.each<[Handler, string[], string]>([
    ['handleTaskRunner', ['3', 'codex'], 'Manual tasks do not run an executor, so they have no runner.'],
    ['handleTaskModel', ['3', 'sonnet'], 'Manual tasks do not run an executor, so they have no executor model.'],
    ['handleTaskEffort', ['3', 'high'], 'Manual tasks do not run an executor, so they have no thinking effort.'],
    ['handleTaskMode', ['3', 'plan'], 'Manual tasks do not run an executor, so they have no executor mode.'],
    ['handleTaskSkills', ['3', 'none'], 'Manual tasks do not run an executor, so they take no skills.'],
    ['handleTaskRunner', ['2', 'codex'], 'A script task runs no model, so it has no runner.'],
    ['handleTaskModel', ['2', 'sonnet'], 'A script task runs no model, so it has no model.'],
    ['handleTaskEffort', ['2', 'high'], 'A script task runs no model, so it has no thinking effort.'],
    ['handleTaskMode', ['2', 'plan'], 'A script task runs no model, so it has no mode.'],
    ['handleTaskOps', ['3', 'on'], 'Only an AI task can be an ops task: a manual task already runs outside any worktree.'],
    ['handleTaskRunner', ['4', 'codex'], 'A subplanner\'s runner is not set by hand: ask the planner to move this task.'],
    ['handleTaskOps', ['1.1', 'on'], 'A subtask runs with its parent; make the parent an ops task instead.'],
  ])('%s %j is refused and sends nothing', async (handler, args, line) => {
    expect(await edit(handler, args)).toEqual({ stdout: '', stderr: line, exitCode: 1, sent: [] });
  });

  it.each([
    ['1', '#1 Implement is a change task: it runs in its own worktree.'],
    ['3', '#3 Sign off is a change task: it runs in its own worktree.'],
    ['4', 'A delegated task is neither a change nor an ops task: the tasks its subplanner plans are.'],
    ['5', '#5 Deploy is an ops task: it runs in your checkout once the work it depends on is merged.'],
  ])('task-ops %s with no value says what the task is', async (ref, line) => {
    const { stdout, sent } = await edit('handleTaskOps', [ref]);
    expect(stdout.split('\n')[1]).toBe(line);
    expect(sent).toEqual([]);
  });

  it('task-runner on a subplanner with no value shows its runner and offers no change', async () => {
    const { stdout, exitCode, sent } = await edit('handleTaskRunner', ['4']);
    expect(stdout).toContain('* claude-code');
    expect(stdout).toContain('A subplanner\'s runner is not set by hand: ask the planner to move this task.');
    expect(stdout).not.toContain('Usage:');
    expect({ exitCode, sent }).toEqual({ exitCode: null, sent: [] });
  });

  const SCRIPT_IS_OPS = 'A script task is an ops task already: it runs in your checkout.';

  it.each<[Handler, string[], string]>([
    ['handleTaskOps', ['2', 'on'], SCRIPT_IS_OPS],
    ['handleTaskOps', ['2', 'off'], SCRIPT_IS_OPS],
    ['handleTaskOps', ['4', 'on'], 'A delegated task is neither a change nor an ops task: the tasks its subplanner plans are.'],
    ['handleTaskOps', ['4', 'off'], 'A delegated task is neither a change nor an ops task: the tasks its subplanner plans are.'],
    ['handleTaskSkills', ['2', 'none'], 'A script task runs no model, so it takes no skills.'],
  ])('%s %j is refused in the words of the TUI', async (handler, args, line) => {
    expect(await edit(handler, args)).toEqual({ stdout: '', stderr: line, exitCode: 1, sent: [] });
  });

  it('task-ops on a script task with no value says it is an ops task already', async () => {
    const { stdout, exitCode, sent } = await edit('handleTaskOps', ['2']);
    expect(stdout.split('\n')[1]).toBe(SCRIPT_IS_OPS);
    expect({ exitCode, sent }).toEqual({ exitCode: null, sent: [] });
  });
});
