import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';
import type { ChildPlanEntry, PlanListFilter, RunView, Task } from '@ordewell/core';
import { ChatBridgeContext, type ChatBridge } from '../../../bridge';
import { DelegationOfferedContext } from '../../delegationOffered';
import { PlanFilterContext } from '../../planFilter';
import PlanCardGroup from '../PlanCardGroup';

const task = (id: string, order: number, over: Partial<Task> = {}): Task => ({ id, order, title: id, description: '', type: 'ai', status: 'pending', dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'build', ...over }) as Task;
const sub = (id: string, order: number, over: Partial<Task> = {}): Task => task(id, order, { type: 'delegated', goal: id, status: 'in_progress', ...over });
const entry = (sessionId: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, node: `root/${sessionId}`, parent: 'root', taskId: sessionId, title: sessionId, depth: 1, state: 'working', ...over });

const TASKS = [task('done', 1, { status: 'completed' }), sub('sub-done', 2, { status: 'completed' }), task('works', 3, { status: 'in_progress' }), sub('sub-works', 4), sub('sub-asks', 5), task('fails', 6, { status: 'failed' }), task('later', 7), sub('sub-later', 8, { status: 'pending' })];
const TREE = [entry('sub-works'), entry('sub-asks'), entry('deep', { parent: 'sub-asks', depth: 2, leftToPerson: ['q'] })];

function Plan({ filter, tasks = TASKS, tree = TREE, onOpenPlan }: { filter?: PlanListFilter; tasks?: Task[]; tree?: ChildPlanEntry[]; onOpenPlan?: (id: string, taskId?: string) => void }) {
  const bridge = React.useMemo(() => ({ post: vi.fn(), subscribe: () => () => undefined }) as unknown as ChatBridge, []);
  return <ChatBridgeContext.Provider value={bridge}><DelegationOfferedContext.Provider value><PlanFilterContext.Provider value={filter}>
    <PlanCardGroup rows tasks={tasks} run={{ ...EMPTY_RUN, tasks } as unknown as RunView} models={[]} tree={tree} onOpenPlan={onOpenPlan} onOpenChild={() => undefined} />
  </PlanFilterContext.Provider></DelegationOfferedContext.Provider></ChatBridgeContext.Provider>;
}
const drawn = () => [...document.querySelectorAll<HTMLElement>('[data-task-id]')].map((row) => row.dataset.taskId);
const heads = () => screen.queryAllByRole('heading', { level: 3 }).map((head) => head.textContent?.replace(/^[▸▾] /, ''));

describe('one list under four headings', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('draws each task once, a subplanner in its own group, and nothing of what is done until asked', () => {
    render(<Plan />);
    expect(heads()).toEqual(['Needs you 2', 'Running 2', 'Next 2', 'Done 2']);
    expect(drawn()).toEqual(['sub-asks', 'fails', 'sub-works', 'works', 'later', 'sub-later']);
    fireEvent.click(screen.getByRole('button', { name: /Done 2/ }));
    expect(drawn().slice(-2)).toEqual(['sub-done', 'done']);
  });

  it.each([
    ['needs-you', ['sub-asks', 'fails']], ['running', ['sub-works', 'works']], ['next', ['later', 'sub-later']], ['done', ['sub-done', 'done']], ['subplanners', ['sub-asks', 'sub-works', 'sub-later', 'sub-done']],
  ] as const)('narrows to %s, subplanners with the rest', (filter, ids) => {
    render(<Plan filter={filter} />);
    expect(drawn()).toEqual(ids);
  });

  it('says in a few words that a choice is empty', () => {
    render(<Plan filter="done" tasks={[task('works', 1, { status: 'in_progress' })]} />);
    expect(screen.getByRole('status').textContent).toBe('Nothing is done yet.');
  });

  it('unfolds the plans below a subplanner, and goes to the question one of them left', () => {
    const onOpenPlan = vi.fn();
    render(<Plan onOpenPlan={onOpenPlan} />);
    expect(screen.queryByRole('list', { name: 'Subplanners of sub-asks' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Subplanners of sub-asks, 1' }));
    fireEvent.click(within(screen.getByRole('list', { name: 'Subplanners of sub-asks' })).getByRole('button', { name: /^Open subplanner deep/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Answer in deep' }));
    expect(onOpenPlan.mock.calls).toEqual([['deep', 'q'], ['deep', 'q']]);
  });

  it('keeps a stage heading and the plan\'s order while nothing has started', () => {
    render(<Plan tasks={[task('a', 1), task('b', 2, { dependencies: ['a'] })]} />);
    expect(heads()).toEqual(['Stage 1', 'Stage 2']);
  });

  it('holds a row where it is under the pointer, then moves it with the focus and its open card', () => {
    vi.useFakeTimers();
    const before = [task('a', 1, { status: 'in_progress' }), task('b', 2)];
    const { rerender } = render(<Plan tasks={before} />);
    const heading = screen.getByRole('button', { name: /^#1 a/ });
    fireEvent.click(heading);
    heading.focus();
    fireEvent.pointerMove(heading);
    rerender(<Plan tasks={[{ ...before[0]!, status: 'completed' }, { ...before[1]!, status: 'in_progress' }]} />);
    expect(drawn()).toEqual(['a', 'b']);
    act(() => { vi.advanceTimersByTime(2_000); });
    // Done is folded, and the card being read stays.
    expect(drawn()).toEqual(['b', 'a']);
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('aria-expanded')).toBe('true');
  });
});
