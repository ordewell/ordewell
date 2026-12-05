import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import PlanCardGroup from '../PlanCardGroup';
import { RunnerModelNotesContext } from '../../modelLoading';
import type { Task, DiscoveredModel } from '@ordewell/core';
import { EMPTY_RUN } from '@ordewell/core/plan-utils';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    order: 1,
    title: 'Test task',
    description: 'A task',
    type: 'ai',
    status: 'pending',
    dependencies: [],
    subtasks: [],
    assignedRunner: 'claude-code',
    taskMode: 'build',
    ...overrides,
  };
}

const RUNNERS = [
  { id: 'claude-code', displayName: 'Claude Code' },
  { id: 'codex', displayName: 'Codex' },
];

const CODEX_MODELS: DiscoveredModel[] = [{ modelId: 'gpt-5-codex', modelLabel: 'GPT-5 Codex', variants: [] }];
const CLAUDE_MODELS: DiscoveredModel[] = [{ modelId: 'claude-sonnet-4-5', modelLabel: 'Claude Sonnet 4.5', variants: [] }];

describe('PlanCardGroup — per-task runner', () => {
  it('forwards a runner change up with the task id', () => {
    const onRunnerChange = vi.fn();
    render(<PlanCardGroup run={EMPTY_RUN} tasks={[makeTask()]} models={[]} runners={RUNNERS} onRunnerChange={onRunnerChange} />);
    act(() => { fireEvent.click(screen.getByText('Test task')); });

    act(() => { fireEvent.change(screen.getByLabelText('Runner'), { target: { value: 'codex' } }); });

    expect(onRunnerChange).toHaveBeenCalledWith('t1', 'codex');
  });

  it('scopes the model list to the task own runner, not the plan first runner', () => {
    // The model and mode lists a card shows must follow that card's runner —
    // two tasks on different runners cannot share one catalog.
    render(
      <PlanCardGroup run={EMPTY_RUN}
        tasks={[makeTask({ assignedRunner: 'codex' })]}
        models={CLAUDE_MODELS}
        modelsByRunner={{ 'claude-code': CLAUDE_MODELS, codex: CODEX_MODELS }}
        modesByRunner={{ 'claude-code': [{ id: 'default', label: 'Default', description: 'd' }], codex: [{ id: 'agent', label: 'Agent', description: 'd' }] }}
        runners={RUNNERS}
        onRunnerChange={vi.fn()}
        onModelChange={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    act(() => { fireEvent.click(screen.getByText('Test task')); });

    const mode = screen.getByLabelText('Mode') as HTMLSelectElement;
    expect([...mode.options].map((o) => o.value)).toEqual(['agent']);
  });
});

describe('PlanCardGroup — a runner that lists no models', () => {
  const REASON = 'Codex did not answer when asked for its models. Check that it starts in a terminal, then refresh the models.';

  function openCard(tasks: Task[]) {
    render(
      <RunnerModelNotesContext.Provider value={{ codex: REASON }}>
        <PlanCardGroup run={EMPTY_RUN}
          tasks={tasks}
          models={CLAUDE_MODELS}
          modelsByRunner={{ 'claude-code': CLAUDE_MODELS, codex: [] }}
          runners={RUNNERS}
          onRunnerChange={vi.fn()}
          onModelChange={vi.fn()}
          onAddTask={vi.fn()}
        />
      </RunnerModelNotesContext.Provider>,
    );
    act(() => { fireEvent.click(screen.getByText('Test task')); });
  }

  it('offers none of another runner\'s models for the task, and says why', () => {
    openCard([makeTask({ assignedRunner: 'codex' })]);

    expect(screen.getByText(REASON)).toBeInTheDocument();
    act(() => { fireEvent.click(screen.getByText('Select model...')); });
    expect(screen.queryByText('Claude Sonnet 4.5')).toBeNull();
  });

  it('holds for a subtask on that runner', () => {
    openCard([makeTask({ subtasks: [makeTask({ id: 's1', title: 'Sub step', assignedRunner: 'codex' })] })]);
    act(() => { fireEvent.click(screen.getByText('Sub step')); });

    expect(screen.getByText(REASON)).toBeInTheDocument();
    act(() => { fireEvent.click(screen.getAllByText('Select model...')[1]!); });
    // The parent's own picker is on its own runner; the subtask's lists nothing.
    expect(screen.queryByText('Claude Sonnet 4.5')).toBeNull();
  });

  it('holds for a task being added', () => {
    openCard([makeTask()]);
    act(() => { fireEvent.click(screen.getByText('+ Add task')); });
    const form = document.querySelector('.task-add-form') as HTMLElement;
    act(() => { fireEvent.change(within(form).getByLabelText('Runner'), { target: { value: 'codex' } }); });

    expect(within(form).getByText(REASON)).toBeInTheDocument();
    expect(within(form).queryByText(/Claude Sonnet 4\.5/)).toBeNull();
  });
});
