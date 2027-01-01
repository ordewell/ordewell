import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EMPTY_RUN, INTERRUPTED_REASON, createTask, type RunTask, type Task } from '@ordewell/core';
import { planList } from '@ordewell/core/plan-utils';
import TaskCard from '../components/TaskCard';
import SubTaskCard from '../components/SubTaskCard';
import SubTaskRow from '../components/SubTaskRow';
import PlanHeader from '../components/PlanHeader';
import { planRowLine, planRowLook } from '../planFilter';
import { statusOf } from '../../design/status';

const verdict = (reason: string): Task['verdict'] => ({ outcome: 'fail', reason, checks: [], decidedAt: '2026-10-01T00:00:00Z' });
const task = (over: Partial<Task> = {}): Task => ({ ...createTask({ id: 't1', order: 1, title: 'Build it', prompt: 'do it' }), status: 'failed', verdict: verdict(INTERRUPTED_REASON), subtasks: [], assignedRunner: 'codex', ...over }) as Task;
const broken = (over: Partial<Task> = {}): Task => task({ verdict: verdict('The tests failed.'), ...over });

const rowOf = (one: Task) => planList<Task>({ tasks: [one], run: { ...EMPTY_RUN, tasks: [one as unknown as RunTask], escalations: undefined } }).groups.flatMap(({ rows }) => rows)[0]!;

const card = (one: Task, props: Partial<React.ComponentProps<typeof TaskCard>> = {}) =>
  render(<TaskCard task={one} models={[]} run={{ verdict: one.verdict }} onRetry={vi.fn()} onSkip={vi.fn()} {...props} />);

/** Every word, name and tooltip the render puts before a person. */
const said = (from: Element): string => [from.textContent, ...[...from.querySelectorAll('[title], [aria-label]')].flatMap((el) => [el.getAttribute('title'), el.getAttribute('aria-label')])].join(' | ');

describe('a task a restart cut off, on the plan\'s rows and cards (ADR-0081)', () => {
  it('is marked as waiting for the person, in its own word', () => {
    expect(statusOf('interrupted')).toEqual({ id: 'interrupted', label: 'Interrupted', tone: 'attention' });
    const look = planRowLook(rowOf(task()));
    expect(look.label).toBe('Interrupted');
    expect(planRowLine(rowOf(task()), look)).toBe('Interrupted');
    expect(planRowLook(rowOf(broken())).label).toBe('Failed');
  });

  it('never says Failed on its plan row, and keeps its Retry', () => {
    const one = task();
    const { container } = card(one, { variant: 'row', place: rowOf(one) });
    expect(said(container)).not.toMatch(/failed/i);
    expect(screen.getByRole('img', { name: 'Interrupted' }).getAttribute('data-status')).toBe('interrupted');
    expect(container.querySelector('.task-row-failed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry Build it' })).toBeTruthy();
    // Why, under the row, drawn as a wait and not as a failure.
    expect(container.querySelector('.task-failure-peek')?.className).toContain('interrupted');
  });

  it('says Interrupted on its card\'s badge and check', () => {
    const { container } = card(task(), { isExecuting: true });
    const badge = container.querySelector('.task-status-badge')!;
    expect(badge.textContent).toBe('Interrupted');
    expect(badge.className).toBe('task-status-badge status-blocked');
    expect(said(container)).not.toMatch(/failed/i);
  });

  it('says so on a subtask\'s card and row', () => {
    const parent = task({ id: 'p', status: 'completed', verdict: undefined });
    const sub = task();
    const inCard = render(<SubTaskCard task={sub} parentTask={parent} models={[]} isExecuting run={{ verdict: sub.verdict }} />);
    expect(inCard.container.querySelector('.task-status-badge')?.textContent).toBe('Interrupted');
    inCard.unmount();
    const inRow = render(<SubTaskRow task={sub} parent={{ order: 1, label: '1' }} run={{ verdict: sub.verdict }} onToggle={vi.fn()} onRetry={vi.fn()} />);
    expect(said(inRow.container)).not.toMatch(/failed/i);
    expect(screen.getByRole('button', { name: 'Retry Build it' })).toBeTruthy();
  });

  it('counts apart from the failures in the plan\'s bar', () => {
    render(<PlanHeader looks={[statusOf('interrupted'), statusOf('failed')]} />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('2 tasks: 1 interrupted, 1 failed');
  });

  it('leaves a task that failed as Failed', () => {
    const { container } = card(broken(), { isExecuting: true });
    expect(container.querySelector('.task-status-badge')?.textContent).toBe('Failed');
    expect(container.querySelector('.task-failure-peek')?.className).toBe('task-failure-peek');
  });
});
