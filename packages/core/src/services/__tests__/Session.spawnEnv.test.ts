import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRunner } from '../../interfaces/IRunner';
import type { RunnerSpawnOptions } from '../AbstractRunner';
import type { LegacyPlanState } from '../../models/Task';
import type { ConversationTurn } from '../AiService';
import { FakeRunnerSession } from '../../testing';
import { closeSessions, makeSession, testWorkspace } from './sessionTestKit';

// A host's word for a session's planner reaches every process the session
// spawns, under the workspace's own variables (ADR-0085): a coding agent's
// key route reads it to choose the vendor whose key it hands.

const created = vi.hoisted(() => [] as Array<{ workspaceEnv?: (cwd: string) => Promise<Record<string, string>> }>);

vi.mock('../AiService', async (original) => {
  const actual = await original<typeof import('../AiService')>();
  return {
    ...actual,
    createAiService: (config: Parameters<typeof actual.createAiService>[0], deps: Parameters<typeof actual.createAiService>[1]) => {
      created.push(deps ?? {});
      const turn: ConversationTurn = { kind: 'message', text: 'hi', researchLog: [] };
      return { reset: vi.fn(), startConversation: vi.fn(async () => turn), continueConversation: vi.fn(async () => turn), hasActiveConversation: () => false };
    },
  };
});

afterEach(() => {
  closeSessions();
  created.length = 0;
});

const SESSION_PLANNER = { AI_PROVIDER: 'openrouter', ORCHESTRATOR_MODEL: 'openrouter/auto', ORDEWELL_PLANNER_EFFORT: '' };

describe('what a session\'s processes are spawned with', () => {
  it('a task\'s runner starts with the session\'s planner variables', async () => {
    const spawned: RunnerSpawnOptions[] = [];
    const runner: IRunner = {
      spawn: vi.fn(async (opts: RunnerSpawnOptions) => {
        spawned.push(opts);
        return new FakeRunnerSession('s1', opts.taskId);
      }),
      stop: vi.fn(),
      stopAll: vi.fn(),
      activeCount: 0,
    };
    const session = makeSession({ runner, spawnEnv: () => SESSION_PLANNER });
    const plan = {
      status: 'approved',
      runners: ['claude-code'],
      generatedAt: '2026-12-01T10:00:00.000Z',
      tasks: [{ id: 't1', order: 1, title: 'Add the limiter', type: 'ai', status: 'pending', description: 'd', dependencies: [], assignedRunner: 'claude-code', subtasks: [], prompt: 'do it' }],
    } as unknown as LegacyPlanState;
    session.loadPlan(plan, 'Goal', testWorkspace);

    await session.execute({ command: 'run_task', task: 't1' }, { kind: 'user' });

    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]!.env).toMatchObject(SESSION_PLANNER);
  });

  it('its planner\'s processes start with them too', async () => {
    const session = makeSession({ spawnEnv: () => SESSION_PLANNER });

    await session.startPlanning('Add a limiter', ['claude-code']);

    expect(created).toHaveLength(1);
    expect(await created[0]!.workspaceEnv!(testWorkspace)).toMatchObject(SESSION_PLANNER);
  });
});
