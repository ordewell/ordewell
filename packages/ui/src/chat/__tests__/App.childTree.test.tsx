import React from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChildPlanEntry, ChildPlanView, Escalation, TreeOverview, TreePlanRow } from '@ordewell/core';
import App from '../../test/ChatApp';
import { api, hostOffersDelegation, post } from './webview';

/*
 * The whole tree from where a person is: every plan below on one calm line,
 * read only while it is unfolded, and what waits for the person said once.
 */

const entry = (sessionId: string, over: Partial<ChildPlanEntry> = {}): ChildPlanEntry => ({ sessionId, parent: 'root', node: 'root/1', taskId: 'd', title: 'Reports', depth: 1, state: 'parked', ...over });
const NESTED = entry('nested', { parent: 'child', node: 'root/1/2', taskId: 'n', title: 'CSV writer', depth: 2 });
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
const lines = () => within(screen.getByRole('list', { name: 'Subplanners' })).getAllByRole('button').map((button) => button.textContent);

describe('the whole tree', () => {
  beforeEach(() => { api.post.mockClear(); render(<App />); hostOffersDelegation(); });

  it('shows nothing where nothing was delegated', () => {
    plan('ai');
    tree();
    expect(screen.queryByRole('button', { name: /Subplanners/ })).toBeNull();
  });

  it('counts the plans below, reads them only once unfolded, and says each on a line', () => {
    plan();
    tree(entry('child'), NESTED);
    expect(toggle(/^Subplanners 2/)).toHaveAttribute('aria-expanded', 'false');
    expect(asked()).toEqual([]);
    fireEvent.click(toggle(/^Subplanners/));
    expect(asked()).toEqual([{ type: 'readTree', requestId: expect.any(String), from: 1 }]);
    answer(page([
      row('done', 'root/3', 'Docs', { state: 'ended', status: 'completed', tasks: counts(4) }),
      row('child', 'root/1', 'Reports', { state: 'working', tasks: counts(1, { running: 1, pending: 2 }), tokens: { spent: 1_200_000, budget: 2_000_000, left: 800_000 } }),
      row('nested', 'root/1/2', 'CSV writer', { tasks: counts(0, { waiting: 1 }), waitsFor: 'the plan above to answer: "Which separator?"' }),
      row('bad', 'root/2', 'Charts', { state: 'ended', status: 'failed', tasks: counts(1, { failed: 1 }) }),
    ]));
    expect(lines()).toEqual([
      '2Charts1 of 2 done, 1 failed',
      '1/2CSV writer0 of 1 done · Waits for the plan above to answer: "Which separator?"',
      '1Reports1 of 4 done · 1.2M spent, 800k left',
      '3Docs4 of 4 done',
    ]);
  });

  it('opens a plan from its line, wherever it sits', () => {
    plan();
    tree(entry('child'), NESTED);
    fireEvent.click(toggle(/^Subplanners/));
    answer(page([row('nested', 'root/1/2', 'CSV writer')]));
    fireEvent.click(screen.getByRole('button', { name: /^Open subplanner 1\/2 CSV writer/ }));
    expect(api.post).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'nested' });
  });

  it('puts what is left to the person first', () => {
    plan();
    tree(entry('child'), { ...NESTED, leftToPerson: ['r'] });
    fireEvent.click(toggle(/^Subplanners/));
    answer(page([row('bad', 'root/2', 'Charts', { state: 'ended', status: 'failed' }), row('nested', 'root/1/2', 'CSV writer')]));
    expect(lines()).toEqual(['1/2CSV writer', '2Charts']);
  });

  it('reads the next page on request, keeping the first', () => {
    plan();
    tree(entry('child'));
    fireEvent.click(toggle(/^Subplanners/));
    answer(page([row('child', 'root/1', 'Reports')], { total: 31, next: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Show more: 30 left' }));
    expect(asked().at(-1)).toMatchObject({ from: 2 });
    answer(page([row('last', 'root/9', 'Last')], { from: 2, total: 31 }));
    expect(lines()).toEqual(['1Reports', '9Last']);
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('reads again when the tree moves while it is unfolded, and not once it is folded', async () => {
    plan();
    tree(entry('child'));
    fireEvent.click(toggle(/^Subplanners/));
    answer(page([row('child', 'root/1', 'Reports')]));
    tree(entry('child', { state: 'working' }));
    expect(asked()).toHaveLength(2);
    // A tree that moves again before the answer is read once more after it, not once for each move.
    tree(entry('child'));
    tree(entry('child', { state: 'working' }));
    expect(asked()).toHaveLength(2);
    answer(page([row('child', 'root/1', 'Reports', { state: 'working' })]));
    await act(async () => undefined);
    expect(asked()).toHaveLength(3);
    fireEvent.click(toggle(/^Subplanners/));
    tree(entry('child', { state: 'ended' }));
    expect(asked()).toHaveLength(3);
  });

  it('says why it could not be read, in place of the list', () => {
    plan();
    tree(entry('child'));
    fireEvent.click(toggle(/^Subplanners/));
    post({ type: 'treePage', requestId: asked()[0]!.requestId, error: 'This daemon is older than this window and cannot list its subplanners.' });
    expect(screen.getByText('This daemon is older than this window and cannot list its subplanners.')).toBeTruthy();
  });

  it('lists the plans below a child from inside it, and nothing where there are none', () => {
    tree(entry('child'), NESTED);
    post({ type: 'childView', view: view(entry('child'), row('child', 'root/1', 'Reports', { below: 1 })) });
    fireEvent.click(toggle(/^Plans below 1/));
    expect(asked()).toEqual([{ type: 'readTree', requestId: expect.any(String), under: 'root/1', from: 1 }]);
    post({ type: 'childView', view: view(NESTED, row('nested', 'root/1/2', 'CSV writer')) });
    expect(screen.queryByRole('button', { name: /^Plans below/ })).toBeNull();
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
    expect(api.post).toHaveBeenLastCalledWith({ type: 'openChild', childId: 'nested' });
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
