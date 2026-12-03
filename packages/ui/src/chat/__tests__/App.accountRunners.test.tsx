import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, act } from '@testing-library/react';
import App from '../../test/ChatApp';

function send(msg: unknown) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: msg })); });
}

const task = {
  id: 't1', order: 1, title: 'Only task', description: '', type: 'ai', status: 'pending',
  dependencies: [], subtasks: [], assignedRunner: 'claude-code:work', taskMode: 'default',
};

describe('a task on a runner account, in the chat (ADR-0082)', () => {
  it('names it as the host\'s runner list does, and again after a rename', () => {
    const { container } = render(<App />);
    const list = (label: string) => send({ type: 'setRunners', runners: [
      { id: 'claude-code', displayName: 'Claude Code', enabled: true },
      { id: 'claude-code:work', displayName: label, enabled: true },
    ] });
    list('Claude Code · Client A');
    send({ type: 'planUpdated', plan: { tasks: [task], generatedAt: new Date().toISOString(), status: 'draft', runners: ['claude-code:work'], lastUpdated: new Date().toISOString() } });
    const badge = () => container.querySelector('.task-card .ow-runner-badge')!;

    expect(badge().textContent).toBe('Claude Code · Client A');
    expect(badge().classList.contains('ow-runner-claude-code')).toBe(true);

    list('Claude Code · Client B');
    expect(badge().textContent).toBe('Claude Code · Client B');
  });
});
