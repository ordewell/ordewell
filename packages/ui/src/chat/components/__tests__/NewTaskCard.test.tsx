import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import NewTaskCard from '../NewTaskCard';
import type { Task, DiscoveredModel } from '@ordewell/core';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1', order: 1, title: 'Setup', description: '', type: 'ai', status: 'pending',
    dependencies: [], subtasks: [], assignedRunner: 'claude-code',
    ...overrides,
  };
}

const TASKS: Task[] = [makeTask(), makeTask({ id: 't2', order: 2, title: 'Build' })];

const RUNNERS = [
  { id: 'claude-code', displayName: 'Claude Code' },
  { id: 'codex', displayName: 'Codex' },
];

const MODELS_BY_RUNNER: Record<string, DiscoveredModel[]> = {
  'claude-code': [{ modelId: 'claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', variants: [] }],
  codex: [{ modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [] }],
};

const MODES_BY_RUNNER = {
  'claude-code': [{ id: 'build', label: 'Build', description: 'Edits files' }],
  codex: [{ id: 'agent', label: 'Agent', description: 'Edits files' }],
};

function open(onAdd = vi.fn()) {
  render(
    <NewTaskCard tasks={TASKS} runners={RUNNERS} models={[]}
      modelsByRunner={MODELS_BY_RUNNER} modesByRunner={MODES_BY_RUNNER} onAdd={onAdd} />,
  );
  act(() => { fireEvent.click(screen.getByText('+ Add task')); });
  return onAdd;
}

function depOption(title: string): HTMLElement | null {
  const label = [...document.querySelectorAll('.task-dep-option')].find((l) => l.textContent?.includes(title));
  return (label?.querySelector('input') as HTMLElement | undefined) ?? null;
}

describe('NewTaskCard', () => {
  it('stays out of the way until asked for', () => {
    render(<NewTaskCard tasks={TASKS} runners={RUNNERS} models={[]} onAdd={vi.fn()} />);
    expect(screen.queryByPlaceholderText('Task title')).toBeNull();
  });

  it('defaults to the first runner with that runner first model and its default mode', () => {
    open();

    const runner = screen.getByLabelText('Runner') as HTMLSelectElement;
    expect(runner.value).toBe('claude-code');
    // No blank row: an empty option would let a user unset the runner entirely.
    expect([...runner.options].map((o) => o.value)).toEqual(['claude-code', 'codex']);
    expect((screen.getByLabelText('Mode') as HTMLSelectElement).value).toBe('');
    expect(screen.getByText(/Claude Sonnet 4\.5/)).toBeTruthy();
  });

  it('submits the title, prompt, assignment and dependencies together', () => {
    const onAdd = open();

    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.change(screen.getByPlaceholderText(/Prompt for the runner/), { target: { value: 'do the docs' } }); });
    act(() => { fireEvent.click(depOption('Build')!); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).toHaveBeenCalledWith({
      title: 'Write docs',
      prompt: 'do the docs',
      assignedRunner: 'claude-code',
      assignedModel: expect.objectContaining({ modelId: 'claude-sonnet-4-5' }),
      taskMode: undefined,
      dependencies: ['t2'],
    });
  });

  it('submits a mode the user picked', () => {
    const onAdd = open();

    act(() => { fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'build' } }); });
    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ taskMode: 'build' }));
  });

  it('falls back to the title as the prompt', () => {
    const onAdd = open();

    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Write docs' }));
  });

  it('re-picks the model and mode when the runner changes, since neither exists on both', () => {
    const onAdd = open();

    act(() => { fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'build' } }); });
    act(() => { fireEvent.change(screen.getByLabelText('Runner'), { target: { value: 'codex' } }); });
    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({
      assignedRunner: 'codex',
      assignedModel: expect.objectContaining({ modelId: 'gpt-5-codex' }),
      taskMode: undefined,
    }));
  });

  it('adds the task on a model id the user typed, which the runner does not list', () => {
    const onAdd = open();

    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Claude Sonnet 4.5')); });
    act(() => { fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: 'claude-opus-4-9' } }); });
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Use model "claude-opus-4-9"' })); });

    expect(document.querySelector('.model-picker-label')?.textContent).toBe('claude-opus-4-9');
    act(() => { fireEvent.click(screen.getByText('Add task')); });
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({
      assignedRunner: 'claude-code',
      assignedModel: expect.objectContaining({ modelId: 'claude-opus-4-9' }),
    }));
  });

  it('drops a typed model id when the runner changes, since it was typed for the other runner', () => {
    const onAdd = open();

    act(() => { fireEvent.click(screen.getByText('Claude Sonnet 4.5')); });
    act(() => { fireEvent.change(screen.getByPlaceholderText('Search models...'), { target: { value: 'claude-opus-4-9' } }); });
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'Use model "claude-opus-4-9"' })); });
    act(() => { fireEvent.change(screen.getByLabelText('Runner'), { target: { value: 'codex' } }); });
    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({
      assignedRunner: 'codex',
      assignedModel: expect.objectContaining({ modelId: 'gpt-5-codex' }),
    }));
  });

  it('offers every existing task as a dependency, since a new task lands last', () => {
    open();
    expect(depOption('Setup')).toBeTruthy();
    expect(depOption('Build')).toBeTruthy();
  });

  it('refuses to add a task with no title', () => {
    const onAdd = open();
    expect((screen.getByText('Add task') as HTMLButtonElement).disabled).toBe(true);

    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(onAdd).not.toHaveBeenCalled();
  });

  it('clears the form after adding, so the next task starts blank', () => {
    open();

    act(() => { fireEvent.change(screen.getByPlaceholderText('Task title'), { target: { value: 'Write docs' } }); });
    act(() => { fireEvent.click(screen.getByText('Add task')); });

    expect(screen.getByText('+ Add task')).toBeTruthy();
    act(() => { fireEvent.click(screen.getByText('+ Add task')); });
    expect((screen.getByPlaceholderText('Task title') as HTMLInputElement).value).toBe('');
  });

  it('lists a mode the host cannot run as disabled, with its reason', () => {
    const reason = "Codex's sandbox cannot start on this host.";
    render(
      <NewTaskCard tasks={TASKS} runners={RUNNERS} models={[]} modelsByRunner={MODELS_BY_RUNNER}
        modesByRunner={{ ...MODES_BY_RUNNER, codex: [
          { id: 'agent', label: 'Agent', description: 'Edits files', unavailable: reason },
          { id: 'fullAccess', label: 'Full access', description: 'No sandbox' },
        ] }}
        onAdd={vi.fn()} />,
    );
    act(() => { fireEvent.click(screen.getByText('+ Add task')); });
    act(() => { fireEvent.change(screen.getByLabelText('Runner'), { target: { value: 'codex' } }); });

    const options = [...(screen.getByLabelText('Mode') as HTMLSelectElement).options];
    expect(options.find((o) => o.value === 'agent')).toMatchObject({ disabled: true, textContent: expect.stringContaining(reason) });
    expect(options.find((o) => o.value === 'fullAccess')?.disabled).toBe(false);
  });
});
