import React from 'react';
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SubTaskCard from '../SubTaskCard';
import type { Task } from '@ordewell/core';

const task = (over: Partial<Task>): Task => ({
  id: 't1', order: 1, title: 'Publish', description: '', type: 'ai', status: 'pending',
  dependencies: [], subtasks: [], assignedRunner: 'claude-code', ...over,
});

describe('SubTaskCard: a script task (ADR-0035)', () => {
  it('is labelled a script, and shows the commands it runs', () => {
    render(<SubTaskCard task={task({ type: 'script', commands: [['git', 'push', 'origin', 'main']] })}
      parentTask={task({ id: 'p1', order: 2, title: 'Parent' })} models={[]} />);

    expect(screen.getByText('Script')).toBeTruthy();
    expect(screen.queryByText('Manual')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Publish/ }));
    expect(screen.getByLabelText('Script body').textContent).toContain('git push origin main');
  });
});
