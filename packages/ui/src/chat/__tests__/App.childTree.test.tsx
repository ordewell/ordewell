import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChildPlanEntry, ChildPlanView, Escalation, TreeOverview, TreePlanRow } from '@ordewell/core';
import App from '../../test/ChatApp';
import { api, hostOffersDelegation, post } from './webview';

/*
 * The whole tree from where a person is: the plans below a row, a line each,
 * read only while they are unfolded, and what waits for the person said once.
 */

const entry = (sessionId: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, parent: 'root', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'parked', ...over });
const NESTED = entry('nested', { parent: 'child', node: 'root/1/2', taskId: 'n', title: 'CSV writer', depth: 2 });
const BAD = entry('bad', { parent: 'child', node: 'root/1/3', taskId: 'b', title: 'Charts', depth: 2 });
const DOCS = entry('docs', { parent: 'child', node: 'root/1/4', taskId: 'o', title: 'Docs', depth: 2 });
const row = (sessionId: string, node: string, title: string, over: Partial<TreePlanRow> = {}): TreePlanRow => ({
  sessionId, node, parent: 'root', depth: node.split('/').length - 1, taskId: sessionId, task: '#1', title, goal: title, state: 'parked', status: 'in_progress', below: 0, ...over,
});
const page = (plans: TreePlanRow[], over: Partial<TreeOverview> = {}): TreeOverview => ({ plans, from: 1, total: plans.length, states: { working: 0, parked: plans.length, ended: 0 }, ...over });
const counts = (completed: number, over: object = {}) => ({ completed, running: 0, waiting: 0, pending: 0, failed: 0, skipped: 0, ...over });

type Asked = { type: string; requestId: string; under?: string; from: number };
const asked = () => api.post.mock.calls.map(([message]) => message as Asked).filter((message) => message.type === 'readTree');
const answer = (view: TreeOverview, at = asked().length - 1) => post({ type: 'treePage', requestId: asked()[at]!.requestId, view });
const plan = (type = 'delegated') => post({ type: 'planUpdated', plan: { tasks: [{ id: 'd', order: 1, title: 'Reports', type, status: 'in_progress', description: '', dependencies: [], subtasks: [] }], generatedAt: '', lastUpdated: '', status: 'approved', runners: [] } } as never);
const tree = (...children: ChildPlanEntry[]) => post({ type: 'children', rootId: 'root', children });
const view = (child: ChildPlanEntry, own?: TreePlanRow): ChildPlanView => ({ child, ...(own ? { row: own } : {}), plan: null, run: { tasks: [], runMerge: null, handoff: null, mergeResult: null } }) as unknown as ChildPlanView;
const toggle = (name: RegExp) => screen.getByRole('button', { name });
const lines = () => within(screen.getByRole('list', { name: 'Subplanners of Reports' })).getAllByRole('button').map((button) => button.textContent);

describe('the whole tree', () => {
  beforeEach(() => { api.post.mockClear(); render(<App />); hostOffersDelegation(); });

  it('shows nothing where nothing was delegated', () => {
    plan('ai');
    tree();
    expect(screen.queryByRole('button', { name: /Subplanners/ })).toBeNull();
  });

  it('counts the plans below on their row, reads them only once unfolded, and says each on a line', () => {
    plan();
    tree(entry('child'), NESTED, BAD, DOCS);
    expect(toggle(/^Subplanners of Reports, 3/)).toHaveAttribute('aria-expanded', 'false');
    expect(asked()).toEqual([]);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    expect(asked()).toEqual([{ type: 'readTree', requestId: expect.any(String), under: 'root/1', from: 1 }]);
    answer(page([
      row('docs', 'root/1/4', 'Docs', { state: 'ended', status: 'completed', tasks: counts(4) }),
      row('nested', 'root/1/2', 'CSV writer', { tasks: counts(0, { waiting: 1 }), waitsFor: 'the plan above to answer: "Which separator?"' }),
      row('bad', 'root/1/3', 'Charts', { state: 'ended', status: 'failed', tasks: counts(1, { failed: 1 }) }),
    ]));
    expect(lines()).toEqual([
      'CSV writer0 of 1Waits for the plan above to answer: "Which separator?"',
      'Charts1 of 2Failed · 1 failed inside',
      'Docs4 of 4Passed',
    ]);
  });

  it('opens a plan from its line, wherever it sits', () => {
    plan();
    tree(entry('child'), NESTED);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    fireEvent.click(screen.getByRole('button', { name: /^Open subplanner CSV writer/ }));
    expect(api.post).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'nested' });
  });

  it('puts what is left to the person first', () => {
    plan();
    tree(entry('child'), BAD, { ...NESTED, leftToPerson: ['r'] });
    fireEvent.click(toggle(/^Subplanners of Reports/));
    answer(page([row('bad', 'root/1/3', 'Charts', { state: 'ended', status: 'failed' }), row('nested', 'root/1/2', 'CSV writer')]));
    expect(lines()).toEqual(['CSV writerNeeds you', 'ChartsFailed']);
  });

  it('reads the next page on request, keeping the first', () => {
    plan();
    tree(entry('child'), NESTED, BAD);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    answer(page([row('nested', 'root/1/2', 'CSV writer')], { total: 2, next: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Show more: 1 left' }));
    expect(asked().at(-1)).toMatchObject({ from: 2 });
    answer(page([row('bad', 'root/1/3', 'Charts')], { from: 2, total: 2 }));
    expect(lines()).toEqual(['CSV writerRunning', 'ChartsRunning']);
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('reads again when the tree moves while it is unfolded, and not once it is folded', async () => {
    plan();
    tree(entry('child'), NESTED);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    answer(page([row('nested', 'root/1/2', 'CSV writer')]));
    tree(entry('child'), { ...NESTED, state: 'working' });
    expect(asked()).toHaveLength(2);
    // A tree that moves again before the answer is read once more after it, not once for each move.
    tree(entry('child'), NESTED);
    tree(entry('child'), { ...NESTED, state: 'working' });
    expect(asked()).toHaveLength(2);
    answer(page([row('nested', 'root/1/2', 'CSV writer', { state: 'working' })]));
    await act(async () => undefined);
    expect(asked()).toHaveLength(3);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    tree(entry('child'), { ...NESTED, state: 'ended' });
    expect(asked()).toHaveLength(3);
  });

  it('says why it could not be read, over the names the tree has told', () => {
    plan();
    tree(entry('child'), NESTED);
    fireEvent.click(toggle(/^Subplanners of Reports/));
    post({ type: 'treePage', requestId: asked()[0]!.requestId, error: 'This daemon is older than this window and cannot list its subplanners.' });
    expect(screen.getByText('This daemon is older than this window and cannot list its subplanners.')).toBeTruthy();
    expect(lines()).toEqual(['CSV writerRunning']);
  });

  it('lists the plans below a child on its own rows, and nothing where there are none', () => {
    const DEEP = entry('deep', { parent: 'nested', node: 'root/1/2/1', taskId: 'q', title: 'Quoting', depth: 3 });
    const holds = (id: string, title: string) => ({ plan: { tasks: [{ id, order: 1, title, type: 'delegated', status: 'in_progress', description: '', dependencies: [], subtasks: [] }], generatedAt: '', lastUpdated: '', status: 'approved', runners: [] } });
    tree(entry('child'), NESTED, DEEP);
    post({ type: 'childView', view: { ...view(entry('child')), ...holds('n', 'CSV writer') } as never });
    fireEvent.click(toggle(/^Subplanners of CSV writer, 1/));
    expect(asked()).toEqual([{ type: 'readTree', requestId: expect.any(String), under: 'root/1/2', from: 1 }]);
    post({ type: 'childView', view: { ...view(NESTED), ...holds('q', 'Quoting') } as never });
    expect(screen.queryByRole('button', { name: /^Subplanners of Quoting/ })).toBeNull();
  });
});

describe('what waits for the person below the root', () => {
  const WAIT: Escalation = {
    id: 'checkpoint:q:1', kind: 'checkpoint', task: { id: 'd', ref: '1/2:#1', title: 'Quote the values' }, reason: 'Checkpoint: Which separator?',
    plan: { sessionId: 'nested', node: '1/2', titles: ['Reports', 'CSV writer'] }, options: [{ id: 'approve', label: 'Approve' }],
  };
  const waits = (...escalations: Escalation[]) => post({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, escalations } } as never);
  const LEFT = { ...NESTED, checkpoints: ['q'], leftToPerson: ['q'] };
  const strip = () => screen.queryByRole('region', { name: 'Questions in subplanners' });
  beforeEach(() => { api.post.mockClear(); });

  it('says where it comes from, and opens there at its task', () => {
    render(<App />);
    plan();
    tree(entry('child'), LEFT);
    waits(WAIT);
    fireEvent.click(screen.getByRole('button', { name: '1 waiting on you' }));
    expect(screen.getByText('In plan 1/2: Reports › CSV writer')).toBeTruthy();
    // The root has a task of the same id, which is not the one that asks.
    expect(screen.queryByRole('button', { name: /^Open task/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open subplanner CSV writer at 1/2:#1 Quote the values' }));
    expect(api.post).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'nested', taskId: 'd' });
    const asking = { id: 'd', order: 1, title: 'Quote the values', type: 'ai', status: 'awaiting_user', description: '', dependencies: [], subtasks: [] };
    post({ type: 'childView', view: { ...view(LEFT), plan: { tasks: [asking], generatedAt: '', lastUpdated: '', status: 'approved', runners: [] } } as never });
    expect(document.activeElement).toBe(screen.getByText('Quote the values').closest('li'));
  });

  it('is not said a second time over the conversation it is listed under', () => {
    render(<App />);
    tree(entry('child'), LEFT);
    expect(strip()).toBeTruthy();
    waits(WAIT);
    expect(strip()).toBeNull();
  });

  it('is the strip\'s to say inside another child, where the list is out of reach', () => {
    render(<App />);
    tree(entry('child'), LEFT);
    waits(WAIT);
    post({ type: 'childView', view: view(entry('child')) });
    expect(within(strip()!).getByRole('button', { name: /CSV writer/ })).toBeTruthy();
  });

  it('is not said over a window that lists it beside every tab', () => {
    render(<App layout="conversation" />);
    tree(entry('child'), LEFT);
    waits(WAIT);
    post({ type: 'childView', view: view(entry('child')) });
    expect(strip()).toBeNull();
  });

  it('leaves out a question the planner above is on', () => {
    render(<App />);
    tree(entry('child'), { ...NESTED, checkpoints: ['q'] });
    expect(strip()).toBeNull();
  });
});
