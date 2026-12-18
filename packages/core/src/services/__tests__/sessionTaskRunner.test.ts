import { describe, it, expect, vi } from 'vitest';
import { createTask, type LegacyPlanState } from '../../models/Task';
import { makeSession, testWorkspace, saves, FakeRunnerSession } from './sessionTestKit';
import type { ModelResolver } from '../ModelResolver';
import type { IRunner } from '../../interfaces/IRunner';
import { RunnerRegistry } from '../../plugins/RunnerRegistry';
import { CODEX_SANDBOX_MODE_REASON } from '../harness/codexSandbox';
import { fakeConfig } from '../../testing';

function planWith(runners: string[] = ['claude-code']): LegacyPlanState {
  return {
    tasks: [
      createTask({
        id: 't1', order: 1, title: 'Refactor PlanStore', prompt: 'do it',
        assignedRunner: 'claude-code',
        assignedModel: { modelId: 'claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', thinkingEffort: 'high', availableVariants: ['low', 'high'] },
        taskMode: 'acceptEdits',
      }),
    ],
    generatedAt: new Date().toISOString(),
    status: 'approved',
    runners,
    lastUpdated: new Date().toISOString(),
  };
}

/** A resolver that has listed `models` already, as the daemon's has by the time a card is edited: a runner switch reads its cache. */
function resolverFor(models: Record<string, { modelId: string; modelLabel: string; variants: { id: string; label: string }[] }[]>) {
  return { modelsForRunners: vi.fn().mockResolvedValue(models), getCachedRunnerModels: (runner: string) => models[runner] ?? [] } as unknown as Pick<ModelResolver, 'modelsForRunners' | 'getCachedRunnerModels'>;
}

/** A resolver that has listed nothing yet: a runner switch starts the listing and does not wait for it. */
function coldResolver(models: Record<string, unknown>) {
  return { modelsForRunners: vi.fn().mockResolvedValue(models) } as unknown as Pick<ModelResolver, 'modelsForRunners'>;
}

const CODEX_CATALOG = {
  codex: [{ modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }],
};

describe('Session.setTaskRunner onto a Codex whose sandbox cannot start', () => {
  const registry = () => {
    const r = new RunnerRegistry();
    r.setUnavailableModes('codex', { agent: CODEX_SANDBOX_MODE_REASON, plan: CODEX_SANDBOX_MODE_REASON });
    return r;
  };

  it('refuses a read-only task with the reason, rather than landing it on a writable mode', async () => {
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG), registry: registry() });
    const plan = planWith();
    plan.tasks[0].taskMode = 'plan';
    session.loadPlan(plan, 'goal', testWorkspace, { persist: false });

    await expect(session.setTaskRunner('t1', 'codex')).rejects.toThrow(CODEX_SANDBOX_MODE_REASON);
    expect(session.planTasks[0]).toMatchObject({ assignedRunner: 'claude-code', taskMode: 'plan' });
  });

  it('refuses under Guarded, where Codex\'s level mode is the sandboxed one, and lands on Full access under Full', async () => {
    const guarded = makeSession({ modelResolver: resolverFor(CODEX_CATALOG), registry: registry(), config: fakeConfig({ autonomousMode: false }) });
    guarded.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });
    await expect(guarded.setTaskRunner('t1', 'codex')).rejects.toThrow(CODEX_SANDBOX_MODE_REASON);

    const full = makeSession({ modelResolver: resolverFor(CODEX_CATALOG), registry: registry() });
    full.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });
    expect((await full.setTaskRunner('t1', 'codex'))!.tasks[0]).toMatchObject({ assignedRunner: 'codex', taskMode: 'fullAccess' });
  });
});

describe('Session.setTaskRunner', () => {
  it('reassigns the model and mode to the new runner catalog', async () => {
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG) });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'codex');

    const task = state!.tasks[0];
    expect(task.assignedRunner).toBe('codex');
    expect(task.assignedModel).toEqual({
      modelId: 'gpt-5-codex',
      modelLabel: 'GPT-5 Codex',
      thinkingEffort: 'high',
      availableVariants: ['low', 'high'],
    });
    // 'acceptEdits' is Claude-only; the toggle (ON in test config) picks codex's autonomous mode, not its first.
    expect(task.taskMode).toBe('fullAccess');
  });

  it('admits the new runner into plan.runners so the next planner turn does not snap it back', async () => {
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG) });
    session.loadPlan(planWith(['claude-code']), 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'codex');

    expect(state!.runners).toContain('codex');
    expect(state!.runners).toContain('claude-code');
  });

  it('only asks discovery for the runner being switched to, where none is cached', async () => {
    const resolver = coldResolver(CODEX_CATALOG);
    const session = makeSession({ modelResolver: resolver });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    await session.setTaskRunner('t1', 'codex');

    expect(resolver.modelsForRunners).toHaveBeenCalledWith(['codex']);
    expect(resolver.modelsForRunners).toHaveBeenCalledTimes(1);
  });

  it('broadcasts the updated plan so every surface sees the derived model and mode', async () => {
    const broadcast = vi.fn();
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG), broadcast });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });
    broadcast.mockClear();

    await session.setTaskRunner('t1', 'codex');

    // A runner change derives three other fields; a `task_updated` naming only
    // the runner would leave the surfaces showing a stale model and mode.
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'plan_generated' }));
  });

  it('derives the model from the new runner allowlist, not its whole catalog', async () => {
    const catalog = {
      codex: [
        { modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
        { modelId: 'gpt-5-mini', modelLabel: 'GPT-5 Mini', variants: [{ id: 'low', label: 'Low' }] },
      ],
    };
    const session = makeSession({
      modelResolver: resolverFor(catalog),
      settings: () => ({ modelAllowlist: { codex: ['gpt-5-mini'] } }),
    });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'codex');

    expect(state!.tasks[0].assignedModel!.modelId).toBe('gpt-5-mini');
  });

  it('ignores an allowlist that matches nothing the new runner offers', async () => {
    const session = makeSession({
      modelResolver: resolverFor(CODEX_CATALOG),
      settings: () => ({ modelAllowlist: { codex: ['claude-sonnet-4-5'] } }),
    });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    // Honoring it would narrow codex's catalog to nothing, and a task derived
    // from an empty catalog keeps claude-code's model on a codex runner.
    const state = await session.setTaskRunner('t1', 'codex');

    expect(state!.tasks[0].assignedModel!.modelId).toBe('gpt-5-codex');
  });

  it('returns null for an unknown task id', async () => {
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG) });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    expect(await session.setTaskRunner('nope', 'codex')).toBeNull();
  });

  it('is a no-op when the task already runs on that runner', async () => {
    const resolver = resolverFor(CODEX_CATALOG);
    const session = makeSession({ modelResolver: resolver });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'claude-code');

    expect(state!.tasks[0].assignedModel!.modelId).toBe('claude-sonnet-4-5');
    expect(state!.tasks[0].taskMode).toBe('acceptEdits');
    expect(resolver.modelsForRunners).not.toHaveBeenCalled();
  });

  it('spawns the new runner when the task is run without an intervening plan reload', async () => {
    const spawn = vi.fn().mockResolvedValue(new FakeRunnerSession('s1', 't1'));
    const session = makeSession({
      modelResolver: resolverFor(CODEX_CATALOG),
      runner: { spawn, stop: vi.fn(), stopAll: vi.fn(), activeCount: 0 } as unknown as IRunner,
    });
    session.loadPlan(planWith(['claude-code']), 'goal', testWorkspace, { persist: false });

    await session.setTaskRunner('t1', 'codex');
    await session.execute({ command: 'run_task', task: 't1' }, { kind: 'user' });

    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ runner: 'codex' }));
  });

  // The old runner's model is not the new one's (ADR-0043): the runner's own default runs it until the user picks one.
  it('keeps the task runnable on the runner\'s own default when nothing is known of its models', async () => {
    const session = makeSession({ modelResolver: coldResolver({ codex: [] }) });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'codex');

    expect(state!.tasks[0].assignedRunner).toBe('codex');
    expect(state!.tasks[0].assignedModel).toBeUndefined();
    expect(state!.tasks[0].taskMode).toBe('fullAccess');
  });
});

describe('Session.setTaskRunner on a manual task', () => {
  it('leaves it on its runner without asking discovery or saving', async () => {
    const plan = planWith();
    plan.tasks[0].type = 'user';
    plan.tasks[0].userSteps = [{ order: 1, instruction: 'by hand', completed: false }];
    const resolver = resolverFor(CODEX_CATALOG);
    const session = makeSession({ modelResolver: resolver });
    session.loadPlan(plan, 'goal', testWorkspace, { persist: false });

    const state = await session.setTaskRunner('t1', 'codex');

    expect(state!.tasks[0].assignedRunner).toBe('claude-code');
    expect(state!.runners).toEqual(['claude-code']);
    expect(resolver.modelsForRunners).not.toHaveBeenCalled();
    expect(saves(session)).not.toHaveBeenCalled();
  });
});

describe('Session.setTaskRunner — what it saves and announces', () => {
  it('saves the retargeted task before announcing the plan', async () => {
    const broadcast = vi.fn();
    const session = makeSession({ modelResolver: resolverFor(CODEX_CATALOG), broadcast });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });
    const order: string[] = [];
    saves(session).mockImplementation((plan) => { order.push(`save:${plan.tasks[0].assignedRunner}`); });
    broadcast.mockImplementation((m: { type: string }) => { order.push(m.type); });

    await session.setTaskRunner('t1', 'codex');

    expect(order.indexOf('save:codex')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('save:codex')).toBeLessThan(order.indexOf('plan_generated'));
  });
});

describe('Session.setTaskRunner — the remembered catalog', () => {
  it('keeps the admitted runner\'s models when a later planner opening discovers only some runners', async () => {
    const modelsForRunners = vi.fn()
      .mockResolvedValueOnce(CODEX_CATALOG)
      // Codex discovery came back empty this time; what was learned before still holds.
      .mockResolvedValue({ 'claude-code': [{ modelId: 'claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', variants: [] }] });
    const session = makeSession({
      modelResolver: { modelsForRunners } as unknown as Pick<ModelResolver, 'modelsForRunners'>,
      aiService: {
        startConversation: vi.fn().mockResolvedValue({ kind: 'message', text: 'ok', researchLog: [] }),
        continueConversation: vi.fn(),
        hasActiveConversation: () => false,
        reset: vi.fn(),
      },
    });
    session.loadPlan(planWith(), 'goal', testWorkspace, { persist: false });
    await session.setTaskRunner('t1', 'codex');

    await session.continueConversation('anything else?');

    // Codex's levels are still known: an effort it lacks is held to the nearest it has.
    const state = await session.updateTask('t1', { assignedModel: { modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', thinkingEffort: 'max' } });
    expect(state!.tasks[0].assignedModel?.thinkingEffort).toBe('high');
  });
});
