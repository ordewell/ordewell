import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChildPlanEntry, ChildPlanView, TreePlanRow } from '@ordewell/core';
import App from '../../test/ChatApp';
import { api, post } from './webview';

/*
 * Steering from inside a subplanner: what it spent and waits for, a stop on
 * each of its tasks and on the whole plan, and a long plan that leaves room
 * for the conversation.
 */

const entry = (over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId: 'child', parent: 'root', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'working', ...over });
const task = (id: string, order: number, title: string, over: object = {}) => ({ id, order, title, type: 'ai', status: 'pending', description: '', dependencies: [], subtasks: [], ...over });
const row = (over: Partial<TreePlanRow> = {}): TreePlanRow => ({
  sessionId: 'child', node: 'root/1', parent: 'root', depth: 1, taskId: 'd', task: '#1', title: 'Reports', goal: 'Reports', state: 'working', status: 'in_progress', below: 0, ...over,
});
function view(tasks: object[], { child = entry(), run = [] as object[], row: own = undefined as TreePlanRow | undefined } = {}): ChildPlanView {
  return {
    child, ...(own ? { row: own } : {}),
    plan: { tasks, generatedAt: '', lastUpdated: '', status: 'approved', runners: [] },
    run: { tasks: run, runMerge: null, handoff: null, mergeResult: null },
  } as unknown as ChildPlanView;
}
const open = (shown: ChildPlanView) => post({ type: 'childView', view: shown });
const sent = (type: string) => api.post.mock.calls.map(([message]) => message as { type: string }).filter((message) => message.type === type);
const tasks = () => screen.getByRole('region', { name: 'Tasks' });
const titles = () => [...tasks().querySelectorAll('.task-title-text')].map((title) => title.textContent);

describe('steering a child plan', () => {
  beforeEach(() => { api.post.mockClear(); render(<App />); });

  it('says what the plan spent, has left and waits for', () => {
    open(view([task('a', 1, 'Write it')], { row: row({ tokens: { spent: 1_200_000, budget: 2_000_000, left: 800_000 }, waitsFor: 'the plan above to answer: "Which format?"' }) }));
    expect(screen.getByText('1.2M tokens spent, 800k left')).toBeTruthy();
    expect(screen.getByText('Waits for the plan above to answer: "Which format?"')).toBeTruthy();
  });

  it('says none of it for a daemon that sends no row', () => {
    open(view([task('a', 1, 'Write it')]));
    expect(document.querySelector('.child-plan-facts')).toBeNull();
  });

  it('offers a stop on each task that runs or waits, naming the task and the plan', () => {
    open(view([
      task('run', 1, 'Write it', { status: 'in_progress' }), task('wait', 2, 'Check it', { status: 'awaiting_user' }),
      task('done', 3, 'Plan it', { status: 'completed' }), task('hand', 4, 'Sign it', { type: 'user', status: 'awaiting_user' }), task('later', 5, 'Ship it'),
    ]));
    expect(within(tasks()).getAllByRole('button', { name: /^Stop/ }).map((button) => button.getAttribute('aria-label'))).toEqual(['Stop #1 Write it, in Reports', 'Stop #2 Check it, in Reports']);
    fireEvent.click(screen.getByRole('button', { name: 'Stop #1 Write it, in Reports' }));
    expect(sent('stopChildTask')).toEqual([{ type: 'stopChildTask', childId: 'child', taskId: 'run' }]);
  });

  it('stops the whole plan from its header, by its name', () => {
    open(view([task('run', 1, 'Write it', { status: 'in_progress' })]));
    fireEvent.click(screen.getByRole('button', { name: 'Stop this plan: Reports' }));
    expect(sent('stopChildPlan')).toEqual([{ type: 'stopChildPlan', childId: 'child' }]);
  });

  it('asks once for a double click, and leaves the focus on the plan\'s name when its stop goes with it', async () => {
    const tasks = [task('run', 1, 'Write it', { status: 'in_progress' })];
    open(view(tasks));
    const stop = screen.getByRole('button', { name: 'Stop this plan: Reports' });
    fireEvent.click(stop, { detail: 1 });
    fireEvent.click(stop, { detail: 2 });
    expect(sent('stopChildPlan')).toHaveLength(1);
    stop.focus();
    open(view(tasks, { child: entry({ state: 'ended' }) }));
    await act(async () => undefined);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Reports' }));
  });

  it('offers no stop on a task that resumes by itself, and says what would end it', () => {
    const paused = { status: 'awaiting_user', awaitingReason: 'usage-limit', resumeAt: new Date(Date.now() + 3_600_000).toISOString() };
    open(view([task('run', 1, 'Write it', paused)], { run: [{ id: 'run', title: 'Write it', subtasks: [], ...paused }] }));
    expect(screen.queryByRole('button', { name: /^Stop #1/ })).toBeNull();
    expect(screen.getByText('It resumes by itself. Stopping this plan ends it.')).toBeTruthy();
  });

  it('offers no stop on a plan that has ended', () => {
    open(view([task('run', 1, 'Write it', { status: 'in_progress' })], { child: entry({ state: 'ended' }) }));
    expect(screen.queryByRole('button', { name: /^Stop/ })).toBeNull();
  });

  it('leaves the focus on the row whose stop went away with its task', async () => {
    open(view([task('run', 1, 'Write it', { status: 'in_progress' })]));
    screen.getByRole('button', { name: /^Stop #1/ }).focus();
    open(view([task('run', 1, 'Write it', { status: 'pending' })]));
    await act(async () => undefined);
    expect(document.activeElement).toBe(screen.getByText('Write it').closest('li'));
  });

  it('gives the focus back to the subplanner\'s button when a person comes back from it', () => {
    const nested = entry({ sessionId: 'nested', parent: 'child', node: 'root/1/1', taskId: 'n', title: 'CSV writer', depth: 2 });
    const parent = view([task('a', 1, 'Write it'), task('n', 2, 'CSV writer', { type: 'delegated', status: 'in_progress' })]);
    post({ type: 'children', rootId: 'root', children: [entry(), nested] });
    open(parent);
    fireEvent.click(screen.getByRole('button', { name: /^Open subplanner: CSV writer/ }));
    open(view([task('leaf', 1, 'Quote it')], { child: nested }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to Reports' }));
    open(parent);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Open subplanner: CSV writer/ }));
  });

  describe('of many tasks', () => {
    const many = Array.from({ length: 200 }, (_, i) => task(`t${i}`, i + 1, `Part ${i + 1}`, { status: i < 100 ? 'completed' : 'pending' }));
    const at = (i: number, over: object) => { const copy = [...many]; copy[i] = { ...many[i]!, ...over }; return copy; };

    it('draws what waits, failed or runs first, then what comes next, and the rest on request', () => {
      let plan = at(150, { status: 'in_progress' });
      plan = plan.map((one, i) => (i === 170 ? { ...one, status: 'failed' } : i === 199 ? { ...one, status: 'awaiting_user' } : one));
      open(view(plan));
      expect(titles()).toEqual(['Part 200', 'Part 171', 'Part 151', 'Part 101']);
      expect(screen.queryByRole('heading', { name: /Stage/ })).toBeNull();
      const all = screen.getByRole('button', { name: 'Show all 200 tasks' });
      expect(all).toHaveAttribute('aria-expanded', 'false');
      all.focus();
      fireEvent.click(all);
      expect(titles()).toHaveLength(200);
      expect(screen.getByRole('heading', { name: 'Stage 1' })).toBeTruthy();
      const fewer = screen.getByRole('button', { name: 'Show fewer tasks' });
      expect(document.activeElement).toBe(fewer);
      fireEvent.click(fewer);
      expect(titles()).toHaveLength(4);
    });

    it('never folds away a question it has a form for', () => {
      const asking = many.map((one, i) => (i >= 180 ? { ...one, status: 'awaiting_user' } : one));
      open(view(asking, { run: asking.slice(180).map((one) => ({ id: one.id, title: one.title, status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: `Is ${one.title} right?`, subtasks: [] })) }));
      expect(screen.getByText('Is Part 200 right?')).toBeTruthy();
      expect(titles()).toHaveLength(20);
    });

    it('shows no more than eight that failed or run, and none of what comes next beside them', () => {
      open(view(many.map((one, i) => (i >= 150 ? { ...one, status: 'failed' } : one))));
      expect(titles()).toEqual(['Part 151', 'Part 152', 'Part 153', 'Part 154', 'Part 155', 'Part 156', 'Part 157', 'Part 158']);
    });

    it('leaves a finished plan to its conversation', () => {
      open(view(many.map((one) => ({ ...one, status: 'completed' })), { child: entry({ state: 'ended' }) }));
      expect(titles()).toEqual([]);
      expect(screen.getByRole('button', { name: 'Show all 200 tasks' })).toBeTruthy();
    });
  });

  it('folds a script\'s body away', () => {
    open(view([task('s', 1, 'Test it', { type: 'script', commands: [['npm', 'test'], ['npm', 'run', 'lint']] })]));
    expect(screen.queryByLabelText('Script body')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Script/ }));
    expect(screen.getByLabelText('Script body').textContent).toContain('npm run lint');
  });
});
