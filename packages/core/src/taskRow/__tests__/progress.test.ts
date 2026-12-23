import { describe, expect, it } from 'vitest';
import { planProgressCount, withRunStatus } from '../../plan-utils';

type T = { id: string; order: number; title: string; status: string; idleSince?: string | null; subtasks?: T[] };
const t = (id: string, status: string, subtasks: T[] = [], idleSince?: string): T => ({ id, order: 1, title: id, status, subtasks, ...(idleSince ? { idleSince } : {}) });

describe('planProgressCount', () => {
  it('counts every task and subtask once, and only passed or skipped ones as done', () => {
    const plan = [
      t('passed', 'completed', [t('sub-passed', 'completed'), t('sub-waiting', 'awaiting_user')]),
      t('skipped', 'skipped'),
      t('failed', 'failed'),
      t('blocked', 'blocked'),
      t('paused', 'awaiting_user'),
      t('running', 'in_progress'),
      t('stalled', 'in_progress', [], '2026-11-01T00:00:00.000Z'),
      t('todo', 'pending'),
    ];
    expect(planProgressCount(plan)).toEqual({ done: 3, total: 10 });
  });

  it('is nothing of nothing for an empty plan', () => {
    expect(planProgressCount([])).toEqual({ done: 0, total: 0 });
  });
});

describe('withRunStatus', () => {
  it('gives every task the status its run holds, subtasks at any depth included', () => {
    const plan = [t('parent', 'pending', [t('child', 'pending', [t('grandchild', 'pending')])]), t('other', 'pending')];
    const run = [t('parent', 'in_progress', [t('child', 'skipped', [t('grandchild', 'completed')])])];

    const live = withRunStatus(plan, run);

    expect(live).toMatchObject([
      { id: 'parent', status: 'in_progress', subtasks: [{ id: 'child', status: 'skipped', subtasks: [{ id: 'grandchild', status: 'completed' }] }] },
      { id: 'other', status: 'pending' },
    ]);
    expect(planProgressCount(live)).toEqual({ done: 2, total: 4 });
  });

  it('carries the run\'s silence, so a stalled task reads as one', () => {
    expect(withRunStatus([t('a', 'in_progress')], [t('a', 'in_progress', [], '2026-11-01T00:00:00.000Z')]))
      .toMatchObject([{ id: 'a', idleSince: '2026-11-01T00:00:00.000Z' }]);
  });

  it('keeps the plan as it is when the run says nothing new', () => {
    const plan = [t('a', 'completed', [t('b', 'pending')])];
    expect(withRunStatus(plan, [])[0]).toBe(plan[0]);
    expect(withRunStatus(plan, plan)[0]).toBe(plan[0]);
  });
});
