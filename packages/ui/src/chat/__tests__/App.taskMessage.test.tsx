import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import App from '../../test/ChatApp';

import { hostApi as api } from '../../test/hostApi';

function send(msg: unknown) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: msg })); });
}

const plan = {
  tasks: [{
    id: 't1', order: 1, title: 'Running task', description: '', type: 'ai' as const,
    status: 'in_progress' as const, dependencies: [], subtasks: [],
    assignedRunner: 'claude-code', taskMode: 'build',
  }],
  generatedAt: new Date().toISOString(),
  status: 'running' as const,
  runners: ['claude-code'],
  lastUpdated: new Date().toISOString(),
};

function setup() {
  render(<App />);
  send({ type: 'planUpdated', plan });
  act(() => { fireEvent.click(screen.getByText('Running task')); });
  api.post.mockClear();
}

const input = () => document.querySelector('.task-message-input') as HTMLTextAreaElement;

describe('messaging a running task from its plan card', () => {
  beforeEach(setup);

  it('sends a plain message, and a Ctrl+Enter one now, through the task-message routes', () => {
    fireEvent.change(input(), { target: { value: 'use Postgres' } });
    act(() => { fireEvent.click(document.querySelector('.task-message-send')!); });
    expect(api.post).toHaveBeenCalledWith({ type: 'sendTaskMessage', taskId: 't1', text: 'use Postgres' });

    fireEvent.change(input(), { target: { value: 'stop now' } });
    act(() => { fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true }); });
    expect(api.post).toHaveBeenCalledWith({ type: 'sendTaskMessageNow', taskId: 't1', text: 'stop now' });
  });

  it('gives way to the answer field while the task asks a question, which sends the words as they are', () => {
    send({ type: 'runView', view: { tasks: [{ id: 't1', title: 'Running task', type: 'ai', status: 'awaiting_user', awaitingReason: 'checkpoint', checkpoint: 'Which author name?', subtasks: [] }], runMerge: null, handoff: null, mergeResult: null } });
    expect(input()).toBeNull();

    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Maria Rossi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(api.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'answerCheckpoint', taskId: 't1', question: 'Which author name?', approved: false, reply: true, reason: 'Maria Rossi' }));

    // The question went meanwhile: the words come back to it.
    const { answerId } = api.post.mock.calls.map(([m]) => m as { type: string; answerId: string }).find((m) => m.type === 'answerCheckpoint')!;
    send({ type: 'checkpointResult', answerId, error: 'It is not waiting at a checkpoint.' });
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your answer').value).toBe('Maria Rossi');
  });
});
