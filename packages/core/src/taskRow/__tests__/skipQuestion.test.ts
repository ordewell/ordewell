import { describe, it, expect } from 'vitest';
import { skipQuestion } from '..';

interface Node {
  id: string;
  order: number;
  title: string;
  status: string;
  dependencies: string[];
  subtasks?: Node[];
  loop?: { body: string[]; maxRounds: number };
}

const node = (id: string, order: number, over: Partial<Node> = {}): Node => ({ id, order, title: `Task ${order}`, status: 'pending', dependencies: [], ...over });

describe('the question a user\'s Skip of a task not started asks', () => {
  it('asks nothing when nothing depends on it', () => {
    const plan = [node('a', 1), node('b', 2, { dependencies: ['a'] }), node('c', 3)];
    expect(skipQuestion(plan, 'c')).toBeNull();
    expect(skipQuestion(plan, 'b')).toBeNull();
  });

  it('names a dependent and says it goes ahead without the task', () => {
    const plan = [node('a', 1, { title: 'Write the docs' }), node('b', 2, { title: 'Publish', dependencies: ['a'] })];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Write the docs? #2 Publish depends on it and will go ahead without it.');
  });

  it('names each task that waits on it, directly, through another or by "*", once', () => {
    const plan = [
      node('a', 1),
      node('b', 2, { dependencies: ['a'] }),
      node('c', 3, { dependencies: ['b'] }),
      node('d', 4, { dependencies: ['*'] }),
    ];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Task 1? #2 Task 2, #3 Task 3 and #4 Task 4 depend on it and will go ahead without it.');
    // Only "*" waits on the last task: nothing else depends on it.
    expect(skipQuestion(plan, 'c')).toBe('Skip #3 Task 3? #4 Task 4 depends on it and will go ahead without it.');
  });

  it('names a task that waits on it through a skipped one, as readiness walks through a skip', () => {
    const plan = [node('a', 1), node('b', 2, { status: 'skipped', dependencies: ['a'] }), node('c', 3, { dependencies: ['b'] })];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Task 1? #3 Task 3 depends on it and will go ahead without it.');
  });

  it('does not walk through a dependent that has started or ended: what waits on it waits on that task', () => {
    for (const status of ['completed', 'in_progress', 'failed']) {
      const plan = [node('a', 1), node('b', 2, { status, dependencies: ['a'] }), node('c', 3, { dependencies: ['b'] })];
      expect(skipQuestion(plan, 'a')).toBeNull();
    }
  });

  it('names a subtask whose own list names a task behind it, even when it also inherits the wait', () => {
    const plan = [
      node('a', 1),
      node('p', 2, { dependencies: ['a'], subtasks: [node('s1', 1, { dependencies: ['b'] }), node('s2', 2)] }),
      node('b', 3, { dependencies: ['a'] }),
    ];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Task 1? #2 Task 2, #2.1 Task 1 and #3 Task 3 depend on it and will go ahead without it.');
  });

  it('names a subtask whose own list names it, not one that only inherits it', () => {
    const plan = [
      node('a', 1),
      node('p', 2, { dependencies: ['a'], subtasks: [node('s1', 1), node('s2', 2)] }),
      node('q', 3, { subtasks: [node('t1', 1, { dependencies: ['a'] })] }),
    ];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Task 1? #2 Task 2 and #3.1 Task 1 depend on it and will go ahead without it.');
  });

  it('leaves out a dependent that has started or ended: only one still waiting goes ahead', () => {
    const plan = [
      node('a', 1),
      node('b', 2, { dependencies: ['a'], status: 'completed' }),
      node('c', 3, { dependencies: ['a'], status: 'in_progress' }),
      node('d', 4, { dependencies: ['a'], status: 'skipped' }),
      node('e', 5, { dependencies: ['a'], status: 'approved' }),
      node('f', 6, { dependencies: ['a'], status: 'pending' }),
    ];
    expect(skipQuestion(plan, 'a')).toBe('Skip #1 Task 1? #5 Task 5 and #6 Task 6 depend on it and will go ahead without it.');
    expect(skipQuestion(plan.slice(0, 4), 'a')).toBeNull();
  });

  it('asks nothing of a task that has started, ended or is held up: its Skip asked nothing before', () => {
    const after = (status: string) => [node('a', 1, { status }), node('b', 2, { dependencies: ['a'] })];
    for (const status of ['failed', 'awaiting_user', 'in_progress', 'completed', 'skipped']) expect(skipQuestion(after(status), 'a')).toBeNull();
    // Blocked by a failure: the question is the one it always had, none.
    const blocked = [node('x', 1, { status: 'failed' }), node('a', 2, { dependencies: ['x'] }), node('b', 3, { dependencies: ['a'] })];
    expect(skipQuestion(blocked, 'a')).toBeNull();
  });

  it('asks nothing of a task the plan does not hold', () => {
    expect(skipQuestion([node('a', 1)], 'gone')).toBeNull();
  });
});
