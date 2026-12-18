import { describe, expect, it, vi } from 'vitest';
import { PlanEditor, type PlanEditCatalog } from '../PlanEditor';
import { PlanOutdatedError } from '../PlanEditError';
import { planRevision } from '../planRevision';
import { PlanStore } from '../PlanStore';
import { createTask, type LegacyPlanState } from '../../models/Task';

/** The editor over a real PlanStore, as two clients of one session share it. */
function setup() {
  const store = new PlanStore();
  const now = '2026-01-01T00:00:00Z';
  const plan: LegacyPlanState = { tasks: [], generatedAt: now, status: 'approved', runners: ['claude-code'], lastUpdated: now };
  store.load([
    createTask({ id: 't1', order: 1, title: 'Setup', prompt: 'setup', assignedRunner: 'claude-code' }),
    createTask({ id: 't2', order: 2, title: 'Build', prompt: 'build', assignedRunner: 'claude-code' }),
  ], ['claude-code']);
  const catalog: PlanEditCatalog = {
    edit: () => ({ modelsByRunner: {}, runnerModes: {} }),
    runner: async () => ({ models: [], modes: [] }),
    cached: () => ({ models: [], modes: [] }),
    admit: () => {},
  };
  const releaseTask = vi.fn(async () => {});
  const busyForRemoval = vi.fn(() => false);
  const stopForRemoval = vi.fn(async (): Promise<string[]> => []);
  const editor = new PlanEditor({
    store,
    plan: () => plan,
    catalog,
    mutate: (op) => (op() ? plan : null),
    scheduler: { releaseMovedResume: (_id, changes) => changes, tick: async () => {}, releaseTask, busyForRemoval, stopForRemoval, planEdited: () => {}, resolverRefusal: () => null, startWhenAllowed: () => {} },
    runs: { taskState: () => undefined, conflictOf: () => null, handoffBranch: null, linkResolver: () => {} },
    broadcast: () => {},
    taskSkills: () => ({ findSkill: () => undefined, searchedDirs: () => [] }),
    notice: () => {},
    approve: () => {},
  });
  const seen = () => planRevision(store.planTasks);
  return { editor, store, releaseTask, busyForRemoval, stopForRemoval, seen };
}

describe('an edit made on an outdated plan', () => {
  it('is refused in plain words, and the newer task stays as it is', async () => {
    const { editor, store, seen } = setup();
    const bothSee = seen();

    await editor.updateTask('t1', { prompt: 'from the laptop' }, { baseRevision: bothSee });
    const second = editor.updateTask('t1', { prompt: 'from the desktop' }, { baseRevision: bothSee });

    await expect(second).rejects.toThrow(PlanOutdatedError);
    await expect(second).rejects.toThrow('Not saved: the plan changed since you opened it. Here is the newer plan.');
    expect(store.get('t1')!.prompt).toBe('from the laptop');
  });

  it('lands when it was made on the plan as it is now, and when no revision is named', async () => {
    const { editor, store, seen } = setup();
    await editor.updateTask('t1', { title: 'One' }, { baseRevision: seen() });
    await editor.updateTask('t2', { title: 'Two' }, { baseRevision: seen() });
    await editor.updateTask('t2', { title: 'Three' });
    expect(store.get('t1')!.title).toBe('One');
    expect(store.get('t2')!.title).toBe('Three');
  });

  it('is not made stale by a task changing status', async () => {
    const { editor, store, seen } = setup();
    const before = seen();
    store.markInProgress('t1');
    await editor.updateTask('t2', { title: 'Still current' }, { baseRevision: before });
    expect(store.get('t2')!.title).toBe('Still current');
  });

  it('removes nothing and releases no runner when stale', async () => {
    const { editor, store, releaseTask, seen } = setup();
    const before = seen();
    await editor.updateTask('t2', { title: 'Changed elsewhere' });

    await expect(editor.removeTask('t1', { baseRevision: before })).rejects.toThrow(PlanOutdatedError);
    expect(store.get('t1')).toBeDefined();
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it('refuses a removal the plan changed under while its task was being stopped, releasing nothing', async () => {
    const { editor, store, releaseTask, busyForRemoval, stopForRemoval, seen } = setup();
    const bothSee = seen();
    let finishStop!: (stopped: string[]) => void;
    busyForRemoval.mockReturnValueOnce(true);
    stopForRemoval.mockImplementationOnce(() => new Promise((resolve) => { finishStop = resolve; }));

    const removal = editor.removeTask('t2', { baseRevision: bothSee });
    await vi.waitFor(() => expect(stopForRemoval).toHaveBeenCalled());
    await editor.updateTask('t2', { prompt: 'edited' }, { baseRevision: bothSee });
    finishStop(['t2']);

    await expect(removal).rejects.toThrow(PlanOutdatedError);
    expect(store.get('t2')!.prompt).toBe('edited');
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it('says only that it was not saved when the wait it was overtaken in stopped no runner', async () => {
    const { editor, store, releaseTask, busyForRemoval, stopForRemoval, seen } = setup();
    const bothSee = seen();
    busyForRemoval.mockReturnValueOnce(true);
    // Only a landing was waited for.
    stopForRemoval.mockImplementationOnce(async () => {
      await editor.updateTask('t2', { prompt: 'edited' }, { baseRevision: bothSee });
      return [];
    });

    await expect(editor.removeTask('t2', { baseRevision: bothSee })).rejects.toThrow('Not saved: the plan changed since you opened it. Here is the newer plan.');
    expect(store.get('t2')!.prompt).toBe('edited');
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it('adds nothing when stale', async () => {
    const { editor, store, seen } = setup();
    const before = seen();
    await editor.updateTask('t2', { title: 'Changed elsewhere' });

    await expect(editor.addTask({ title: 'Extra', prompt: 'extra' }, { baseRevision: before })).rejects.toThrow(PlanOutdatedError);
    expect(store.planTasks).toHaveLength(2);
  });

  it('says which revision it left the plan at', async () => {
    const { editor, seen } = setup();
    const landed = vi.fn();
    await editor.updateTask('t1', { title: 'One' }, { baseRevision: seen(), landed });
    expect(landed.mock.calls).toEqual([[seen()]]);
  });
});
