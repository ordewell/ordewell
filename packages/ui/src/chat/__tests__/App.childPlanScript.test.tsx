import React from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ChildPlanView } from '@ordewell/core';
import App from '../../test/ChatApp';
import { post } from './webview';

describe('a script task in a child plan', () => {
  it('shows the commands it runs, which no user approved one by one', () => {
    render(<App />);
    const script = { id: 'n', order: 1, title: 'Test it', type: 'script', status: 'pending', description: '', dependencies: [], subtasks: [], commands: [['npm', 'test']] };
    post({
      type: 'childView',
      view: {
        child: { sessionId: 'child', parent: 'root', node: '0/1', taskId: 'd', title: 'Delegate', depth: 1, state: 'working' },
        plan: { tasks: [script], generatedAt: '', lastUpdated: '', status: 'approved', runners: [] },
        run: { tasks: [], runMerge: null, handoff: null, mergeResult: null },
      } as unknown as ChildPlanView,
    });

    fireEvent.click(screen.getByRole('button', { name: /Script/ }));
    expect(screen.getByLabelText('Script body').textContent).toContain('npm test');
  });
});
