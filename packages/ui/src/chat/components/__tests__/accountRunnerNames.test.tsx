import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { Task } from '@ordewell/core';
import { RunnerNamesContext } from '../../../design/runners';
import TaskAssignment from '../TaskAssignment';
import TaskSummary from '../TaskSummary';
import PlannerResendBar from '../PlannerResendBar';
import TaskCard from '../TaskCard';
import { taskRowView } from '@ordewell/core/plan-utils';

// A task on an account's runner (ADR-0082), as every component that names its runner draws it.
const NAMES = { 'claude-code': 'Claude Code', 'claude-code:work': 'Claude Code · Work' };

const task = (assignedRunner: string): Task => ({
  id: 't1', order: 1, title: 'Test task', description: 'A task', type: 'ai', status: 'pending',
  dependencies: [], subtasks: [], assignedRunner, taskMode: 'build',
});

const listed = (ui: React.ReactElement) => render(<RunnerNamesContext.Provider value={NAMES}>{ui}</RunnerNamesContext.Provider>);

describe('the assignment line', () => {
  it('names an account\'s runner on the badge and in the tooltip, in the agent\'s colour', () => {
    const { container } = listed(<TaskAssignment task={task('claude-code:work')} />);
    const badge = container.querySelector('.ow-runner-badge')!;
    expect(badge.textContent).toBe('Claude Code · Work');
    expect(badge.classList.contains('ow-runner-claude-code')).toBe(true);
    expect(container.querySelector('.task-assignment')!.getAttribute('title')).toMatch(/^Claude Code · Work · /);
  });

  it('names a plain runner as before', () => {
    const { container } = listed(<TaskAssignment task={task('claude-code')} />);
    expect(container.querySelector('.ow-runner-badge')!.textContent).toBe('Claude Code');
    expect(container.querySelector('.task-assignment')!.getAttribute('title')).toMatch(/^Claude Code · (?!Work)/);
  });
});

describe('the compact summary', () => {
  it('keeps the account\'s name in its tooltip and on its short badge', () => {
    const subject = task('claude-code:work');
    const { container } = listed(<TaskSummary task={subject} row={taskRowView(subject, {})} density="compact" />);
    expect(container.querySelector('.task-summary')!.getAttribute('title')).toMatch(/^Claude Code · Work · /);
    expect(container.querySelector('.ow-runner-badge')!.textContent).toBe('Claude · Work');
  });
});

describe('the planner turn waiting on an account\'s usage limit', () => {
  const at = new Date(Date.now() + 60_000).toISOString();
  const bar = (runner: string) => listed(<PlannerResendBar resend={{ runner, at }} onCancel={() => {}} />).container.textContent;

  it('says whose limit it is by the account\'s name', () => {
    expect(bar('claude-code:work')).toContain('once Claude Code · Work\'s usage limit resets');
    expect(bar('claude-code')).toContain('once Claude Code\'s usage limit resets');
  });
});

describe('a task card\'s runner picker, for a runner its list no longer offers', () => {
  const RUNNERS = [{ id: 'claude-code', displayName: 'Claude Code' }];
  const selected = () => {
    const select = screen.getByLabelText('Runner') as HTMLSelectElement;
    return select.options[select.selectedIndex].textContent;
  };
  const open = (runner: string) => {
    listed(<TaskCard task={task(runner)} models={[]} runners={RUNNERS} onRunnerChange={() => {}} />);
    act(() => { fireEvent.click(screen.getByText('Test task')); });
  };

  it('names an account this machine no longer holds by its id', () => {
    open('claude-code:old');
    expect(selected()).toBe('Claude Code · old');
  });

  it('keeps a plain runner\'s name', () => {
    open('codex');
    expect(selected()).toBe('Codex');
  });

  it('draws the card\'s badge with the listed name and the agent\'s colour', () => {
    const { container } = listed(<TaskCard task={task('claude-code:work')} models={[]} />);
    const badge = container.querySelector('.ow-runner-badge')!;
    expect(badge.textContent).toBe('Claude Code · Work');
    expect(badge.classList.contains('ow-runner-claude-code')).toBe(true);
  });
});
