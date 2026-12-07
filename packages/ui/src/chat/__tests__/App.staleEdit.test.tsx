import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import App from '../../test/ChatApp';
import { hostApi as api } from '../../test/hostApi';

/*
 * Two clients on one session (ADR-0084 M8): an edit names the plan it was made
 * on, which for an open editor is the one it opened on.
 */
const send = (msg: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data: msg })); });

const task = (prompt: string) => ({
  id: 't1', order: 1, title: 'Setup', description: '', prompt, type: 'ai' as const, status: 'pending' as const,
  dependencies: [], subtasks: [], assignedRunner: 'claude-code', taskMode: 'default',
});
const planAt = (revision: string, prompt = 'setup') => ({
  tasks: [task(prompt)], status: 'draft' as const, runners: ['claude-code'],
  generatedAt: '2026-12-07T10:00:00Z', lastUpdated: '2026-12-07T10:00:00Z', revision,
});

const edits = () => api.post.mock.calls.map(([m]) => m as { type: string; revision?: string }).filter((m) => m.type === 'editTask' || m.type === 'removeTask');

describe('a plan edit from the chat', () => {
  beforeEach(() => {
    render(<App />);
    send({ type: 'planUpdated', plan: planAt('r1') });
    api.post.mockClear();
  });

  const openPrompt = () => {
    act(() => { fireEvent.click(screen.getByText('Setup')); });
    act(() => { fireEvent.click(document.querySelector('.task-fold-prompt .task-fold-head') as HTMLElement); });
    act(() => { fireEvent.click(screen.getByTitle('Click to edit prompt')); });
    return document.querySelector('.task-prompt-textarea') as HTMLTextAreaElement;
  };

  it('names the plan its editor opened on, though another client changed it since', () => {
    const editor = openPrompt();
    send({ type: 'planUpdated', plan: planAt('r2', 'changed elsewhere') });

    act(() => { fireEvent.change(editor, { target: { value: 'mine' } }); });
    act(() => { fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true }); });

    expect(edits()).toEqual([{ type: 'editTask', taskId: 't1', edit: { kind: 'prompt', prompt: 'mine' }, revision: 'r1' }]);
  });

  it('names the newest plan heard of otherwise, a run view\'s patch included', () => {
    send({ type: 'runView', view: { tasks: [], runMerge: null, handoff: null, mergeResult: null, revision: 'r3' } });

    act(() => { fireEvent.click(screen.getByTitle('Remove task')); });

    expect(edits()).toEqual([{ type: 'removeTask', taskId: 't1', revision: 'r3' }]);
  });
});
