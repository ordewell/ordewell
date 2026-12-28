import { codexSandboxNotice } from '@ordewell/core';
import { goneTaskText, dependentsNotice, dependentsOf, loopLeaveNotice, loopRemovalRefusal, pastGateConfirmation, titledRefs, resolveUserTaskRef } from '@ordewell/core/plan-utils';
import { refFor, titledRefFor, type ModelView, type TaskView, type TuiState } from '../state';
import { effortEdit, executorRefusal, modeEdit, modelEdit, modesForTask, opsEdit, runnerEdit, skillsEdit, type TaskEdit } from '../taskAssignment';
import { picker, pickerItemsFor } from './pickers';
import { fail, step, withSession, type Step } from './shared';

const send = (state: TuiState, sessionId: string, task: TaskView, { changes, message }: TaskEdit): Step =>
  step(state, [{ type: 'updateTask', sessionId, taskId: task.id, changes, message }]);

export function openTaskRunnerPicker(state: TuiState, task: TaskView): Step {
  const refusal = executorRefusal(task, 'runner');
  if (refusal) return fail(state, refusal);
  const action = { kind: 'set-task-runner' as const, taskId: task.id };
  return step(
    {
      ...state,
      overlay: {
        kind: 'picker',
        picker: picker(`Runner · ${titledRefFor(state, task)}`, pickerItemsFor(state, action), action, {
          hint: 'Changing the runner re-picks this task model, effort and mode for it.',
        }),
      },
    },
  );
}

export function confirmRemoveTask(state: TuiState, task: TaskView): Step {
  // Core refuses a loop's check; asking first would promise a removal it will not make (ADR-0045 L8).
  const refusal = loopRemovalRefusal(task);
  if (refusal) return fail(state, refusal);
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: `Remove ${titledRefFor(state, task)}?`,
      message: [dependentsNotice(dependentsOf(state.tasks, task.id), state.tasks), loopLeaveNotice(state.tasks, task.id)].filter(Boolean).join(' ') || 'This cannot be undone.',
      action: { kind: 'remove-task', taskId: task.id },
    },
  });
}

/** `O` flips a task between change and ops. */
export function toggleTaskOps(state: TuiState, task: TaskView, subtask: boolean, to: boolean = !task.ops): Step {
  if (!state.sessionId) return fail(state, 'No active plan.');
  const edit = opsEdit(refFor(state, task), task, subtask, to);
  if ('refusal' in edit) return fail(state, edit.refusal);
  if (!!task.ops === to) return fail(state, `${refFor(state, task)} is already ${to ? 'an ops' : 'a change'} task.`);
  return send(state, state.sessionId, task, edit);
}

/**
 * A force start passes a merge gate (ADR-0020), but only once the user has
 * seen which work it acts without.
 */
export function confirmForceStartPastGate(state: TuiState, task: TaskView): Step {
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: `Force start ${titledRefFor(state, task)}?`,
      message: pastGateConfirmation(titledRefs(task.mergeGate ?? [], state.tasks), 'It'),
      action: { kind: 'force-start-gated', taskId: task.id },
    },
  });
}

export function openTaskDepsPicker(state: TuiState, task: TaskView): Step {
  const action = { kind: 'set-task-deps' as const, taskId: task.id };
  const items = pickerItemsFor(state, action);
  if (items.length === 0) return fail(state, `No earlier siblings to offer as dependencies for ${refFor(state, task)}.`);
  return step({
    ...state,
    overlay: {
      kind: 'picker',
      picker: picker(`Depends on · ${titledRefFor(state, task)}`, items, action, {
        hint: 'Offers earlier siblings; existing dependencies are kept.',
        multi: true,
        filterable: true,
        chosen: task.dependencies,
      }),
    },
  });
}

export function openTaskSkillsPicker(state: TuiState, task: TaskView): Step {
  const refusal = executorRefusal(task, 'skills');
  if (refusal) return fail(state, refusal);
  const action = { kind: 'set-task-skills' as const, taskId: task.id };
  const items = pickerItemsFor(state, action);
  if (items.length === 0) {
    return fail(state, 'No task skills found. A skill with applies-to: task in .ordewell/skills/ or ~/.ordewell/skills/ shows up here.');
  }
  return step({
    ...state,
    overlay: {
      kind: 'picker',
      picker: picker(`Skills · ${titledRefFor(state, task)}`, items, action, {
        hint: "Attached skills go into this task's prompt when it starts.",
        multi: true,
        filterable: true,
        chosen: task.skills ?? [],
      }),
    },
  });
}

export function assignTaskSkills(state: TuiState, sessionId: string, task: TaskView, skills: string[]): Step {
  return send(state, sessionId, task, skillsEdit(refFor(state, task), skills));
}

export function openTaskModePicker(state: TuiState, task: TaskView): Step {
  const refusal = executorRefusal(task, 'mode');
  if (refusal) return fail(state, refusal);
  const modes = modesForTask(state.modesByRunner, task);
  if (modes.length === 0) {
    return fail(state, `${task.assignedRunner ?? 'This runner'} declares no modes.`);
  }
  const action = { kind: 'set-task-mode' as const, taskId: task.id };
  return step(
    {
      ...state,
      overlay: {
        kind: 'picker',
        picker: picker(`Mode · ${refFor(state, task)}`, pickerItemsFor(state, action), action, {
          hint: [`Modes declared by ${task.assignedRunner}.`, codexSandboxNotice(state.modesByRunner)?.line].filter(Boolean).join(' '),
        }),
      },
    },
  );
}

export function openTaskModelPicker(state: TuiState, task: TaskView): Step {
  const refusal = executorRefusal(task, 'model');
  if (refusal) return fail(state, refusal);
  const action = { kind: 'set-task-model' as const, taskId: task.id };
  return step(
    {
      ...state,
      overlay: {
        kind: 'picker',
        picker: picker(`Model · ${titledRefFor(state, task)}`, pickerItemsFor(state, action), action, {
          hint: task.assignedRunner
            ? `Showing models discovered for ${task.assignedRunner}.`
            : 'Choose the model this task will run with.',
          filterable: true,
          typed: true,
          ...(task.assignedRunner ? { typedRunner: task.assignedRunner } : {}),
        }),
      },
    },
    [{ type: 'loadModels' }],
  );
}

export function openTaskEffortPicker(state: TuiState, task: TaskView): Step {
  const refusal = executorRefusal(task, 'effort');
  if (refusal) return fail(state, refusal);
  if (!task.assignedModel) return fail(state, 'Choose a model for this task before setting its thinking effort.');
  const action = { kind: 'set-task-effort' as const, taskId: task.id };
  return step(
    {
      ...state,
      overlay: {
        kind: 'picker',
        picker: picker(`Thinking effort · ${refFor(state, task)}`, pickerItemsFor(state, action), action, {
          hint: `${task.assignedModel.modelLabel} · choose runner default or a supported effort`,
        }),
      },
    },
    [{ type: 'loadModels' }],
  );
}

export function assignTaskModel(
  state: TuiState,
  sessionId: string,
  task: TaskView,
  model: ModelView,
): Step {
  return send(state, sessionId, task, modelEdit(refFor(state, task), task, model));
}

export function assignTaskRunner(
  state: TuiState,
  sessionId: string,
  task: TaskView,
  runner: string,
  runnerLabel: string,
): Step {
  return send(state, sessionId, task, runnerEdit(refFor(state, task), runner, runnerLabel));
}

export function assignTaskMode(
  state: TuiState,
  sessionId: string,
  task: TaskView,
  mode: string,
  modeLabel: string,
): Step {
  return send(state, sessionId, task, modeEdit(refFor(state, task), mode, modeLabel));
}

export function assignTaskEffort(
  state: TuiState,
  sessionId: string,
  task: TaskView,
  thinkingEffort: string | undefined,
): Step {
  return send(state, sessionId, task, effortEdit(refFor(state, task), task, thinkingEffort));
}

export function addTask(state: TuiState, title: string): Step {
  if (!state.sessionId) {
    return fail(state, 'No active plan to add a task to: describe a goal first, then /add-task <title>.');
  }
  if (!title) {
    return step({
      ...state,
      overlay: { kind: 'prompt', title: 'New task title', value: '', action: { kind: 'add-task' } },
    });
  }
  return step(state, [{ type: 'addTask', sessionId: state.sessionId, title }]);
}

export function taskCommand(
  state: TuiState,
  token: string | undefined,
  run: (sessionId: string, taskId: string) => Step,
): Step {
  return withSession(state, (sessionId) => {
    if (!token) return fail(state, 'Which task? Pass a task id or its number in the plan.');
    const taskId = resolveTaskId(state, token);
    if (!taskId) return fail(state, goneTaskText(state.run.taskNumbers, state.tasks, token) ?? `No task matching "${token}" in the current plan.`);
    return run(sessionId, taskId);
  });
}

/** Users refer to tasks by the number shown in the plan pane as often as by id. */
export function resolveTaskId(state: TuiState, token: string): string | null {
  return resolveUserTaskRef(state.tasks, token, state.run.taskNumbers)?.id ?? null;
}
