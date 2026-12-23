/*
 * A host that quits with a child plan at work, on real repositories (ADR-0081,
 * ADR-0055 D17): every level is left as a crash leaves it, and Resume run goes
 * on in the child it cut, with what landed there kept.
 */

// Part of childRunLifecycle.e2e: split by describe so CI's shards (vitest splits by file) balance. Helpers: childRunLifecycleKit.ts

import { describe, it, expect, afterEach, vi } from 'vitest';
import { flattenTasks } from '../../models/Task';
import { removeDir } from '../../testing';
import { loadChildSession, loadSession } from '../../utils/sessionStore';
import { resumeOwed } from '../resumeRun';
import { closeSessions } from './sessionTestKit';
import { childIdOf, childTask, delegated, DONE, fakeRunner, NOTHING, roots, statusOf, SUBMIT, tree } from './childRunLifecycleKit';

const WAIT = { timeout: 20_000 };

afterEach(async () => {
  await closeSessions();
  while (roots.length) await removeDir(roots.pop()!);
});

describe('a quit with a child plan at work', () => {
  /** A child that landed `a`, with `b` and a script at work, quit there; and a new host on the same files. */
  async function quitAtWork() {
    const runner = fakeRunner({ a: ['a.txt'], b: ['b.txt'] }, { held: ['b'] });
    const scripts = fakeRunner({}, { held: ['s'] });
    const script = { id: 's', order: 3, title: 'Release', description: 's', type: 'script', commands: [['make', 'release']], sliceType: 'AFK', dependencies: [] };
    const first = tree([SUBMIT([childTask('a', 1), childTask('b', 2, ['a']), script]), NOTHING], { runner, scripts, tasks: [delegated({ grants: ['effect'] })] });
    await first.parent.execute({ command: 'run_plan' }, { kind: 'user' });
    await vi.waitFor(() => expect(runner.spawned).toContain('b'), WAIT);
    await vi.waitFor(() => expect(scripts.spawned).toEqual(['s']), WAIT);
    const child = childIdOf(first.parent, 'd')!;

    first.parent.leaveAsItStands();
    first.parent.destroy();
    await first.parent.gone;

    const saved = loadSession('session-root', first.root)!.plan;
    const second = tree([NOTHING, DONE], { runner, scripts, root: first.root, plan: saved });
    const childPlan = () => loadChildSession({ baseDir: first.root, rootSessionId: 'session-root', sessionId: child })!.plan;
    return { runner, child, second, childPlan, scripts };
  }

  it('reads as interrupted at every level, and is work to resume', async () => {
    const { child, second, childPlan } = await quitAtWork();

    expect(statusOf(second.parent, 'd')).toBe('failed');
    expect(childIdOf(second.parent, 'd')).toBe(child);
    expect(resumeOwed(second.parent.planTasks)).toBe(true);
    expect(Object.fromEntries(flattenTasks(childPlan().tasks).map((t) => [t.id, t.status]))).toEqual({ a: 'completed', b: 'failed', s: 'failed' });
  });

  it('goes on in that child: what landed is kept, what was cut runs again, and its script does not', async () => {
    const { runner, child, second, childPlan, scripts } = await quitAtWork();

    const outcome = await second.parent.execute({ command: 'resume_run' }, { kind: 'user' });

    expect(outcome).toMatchObject({ ok: true, payload: { result: { continued: [{ id: 'd' }], started: [], left: [] } } });
    await vi.waitFor(() => expect(runner.spawned.filter((id) => id === 'b')).toHaveLength(2), WAIT);
    // Its subplanner hears why, and decides as for any task of its plan.
    await vi.waitFor(() => expect(second.planner.asked.join('\n')).toContain('"Release" was not run again. It was cut off when Ordewell stopped'), WAIT);
    expect(childIdOf(second.parent, 'd')).toBe(child);
    expect(runner.spawned.filter((id) => id === 'a')).toHaveLength(1);
    expect(scripts.spawned).toEqual(['s']);
    expect(childPlan().tasks.find((t) => t.id === 's')?.status).toBe('failed');
  });
});
