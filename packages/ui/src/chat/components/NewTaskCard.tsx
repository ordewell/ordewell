import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import ModelSelector from './ModelSelector';
import DependencyPicker from './DependencyPicker';
import { runnerOptionsFor } from './TaskCard';
import type { RunnerMode, RunnerOption } from './TaskCard';
import { dependencyCandidates } from '@ordewell/core/plan-utils';
import type { DiscoveredModel, Task, TaskModelAssignment } from '@ordewell/core';

import type { TaskDraft } from '../../shared/protocol';
import { useBoxWords } from '../boxWords';

// Anything the draft leaves unset is derived host-side by `Session.addTask`.
export type { TaskDraft };

interface NewTaskCardProps {
  tasks: Task[];
  runners?: RunnerOption[];
  models: DiscoveredModel[];
  modelsByRunner?: Partial<Record<string, DiscoveredModel[]>>;
  modesByRunner?: Record<string, RunnerMode[]>;
  configuredProviders?: ('openrouter' | 'google' | 'openai_compatible')[];
  modelApiMapping?: Record<string, ('openrouter' | 'google' | 'openai_compatible')[]>;
  onAdd: (draft: TaskDraft) => void;
}

function assignmentFor(model: DiscoveredModel): TaskModelAssignment {
  return {
    modelId: model.modelId,
    modelLabel: model.modelLabel,
    thinkingEffort: undefined,
    availableVariants: model.variants?.map((v) => v.id),
  };
}

export default function NewTaskCard({
  tasks, runners, models, modelsByRunner, modesByRunner, configuredProviders, modelApiMapping, onAdd,
}: NewTaskCardProps) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [runner, setRunner] = useState<string>('');
  // The model the user picked, with the runner it was picked for.
  const [model, setModel] = useState<{ runner: string; assignment: TaskModelAssignment } | undefined>();
  const [mode, setMode] = useState<string>('');
  const [dependencies, setDependencies] = useState<string[]>([]);

  // Before the user picks, there is no assigned runner to keep in the list.
  const runnerOptions = runner ? runnerOptionsFor(runners, runner) : (runners ?? []);
  // The first runner is the default, per the plan's own runner ordering.
  const effectiveRunner = runner || runnerOptions[0]?.id || '';

  const runnerModels = useMemo(
    () => (effectiveRunner ? modelsByRunner?.[effectiveRunner] ?? [] : models),
    [effectiveRunner, modelsByRunner, models],
  );

  const modes = effectiveRunner ? (modesByRunner?.[effectiveRunner] ?? []) : [];

  // A model or mode picked for one runner may not exist on another, so the
  // shown model falls back to that runner's first entry — the same choice the
  // host would derive if we sent nothing. A model picked for this runner is
  // kept, an id typed by hand too: the runner validates last (ADR-0043). The
  // mode falls back to sending nothing: the host's default follows the
  // autonomous toggle, which this view cannot see, and `modes[0]` is not it
  // (Codex lists its sandboxed mode first).
  const effectiveModel = useMemo(() => {
    if (model && (model.runner === effectiveRunner || runnerModels.some((m) => m.modelId === model.assignment.modelId))) return model.assignment;
    return runnerModels[0] ? assignmentFor(runnerModels[0]) : undefined;
  }, [model, effectiveRunner, runnerModels]);
  const effectiveMode = modes.some((m) => m.id === mode) ? mode : '';

  const candidates = useMemo(() => dependencyCandidates(tasks), [tasks]);

  const words = useBoxWords();
  const unadded = useSyncExternalStore(words.subscribe, () => words.read('newTask'));
  // It comes back only to an empty form, and is added again only when asked.
  useEffect(() => {
    if (unadded === undefined || (open && (title || prompt))) return;
    const draft = JSON.parse(unadded) as TaskDraft;
    setOpen(true);
    setTitle(draft.title);
    setPrompt(draft.prompt === draft.title ? '' : draft.prompt ?? '');
    setRunner(draft.assignedRunner ?? '');
    setModel(draft.assignedModel ? { runner: draft.assignedRunner ?? '', assignment: draft.assignedModel } : undefined);
    setMode(draft.taskMode ?? '');
    setDependencies(draft.dependencies);
  }, [unadded]);

  const reset = () => {
    words.write('newTask', undefined);
    setOpen(false);
    setTitle('');
    setPrompt('');
    setRunner('');
    setModel(undefined);
    setMode('');
    setDependencies([]);
  };

  const submit = () => {
    if (!title.trim()) return;
    onAdd({
      title: title.trim(),
      prompt: prompt.trim() || title.trim(),
      assignedRunner: effectiveRunner || undefined,
      assignedModel: effectiveModel,
      taskMode: effectiveMode || undefined,
      dependencies,
    });
    reset();
  };

  if (!open) {
    return (
      <button className="task-add-btn" onClick={() => setOpen(true)} title="Add a task to this plan">
        + Add task
      </button>
    );
  }

  return (
    <div className="task-add-form">
      <input className="task-add-title" placeholder="Task title" value={title} autoFocus
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); reset(); } }} />

      <textarea className="task-prompt-textarea" placeholder="Prompt for the runner (defaults to the title)"
        rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />

      {/* Runner first: it decides which models and modes exist below it. */}
      {runnerOptions.length > 0 && (
        <div className="model-selector">
          <label htmlFor="new-task-runner">Runner</label>
          <select className="ow-select" id="new-task-runner" value={effectiveRunner} onChange={(e) => setRunner(e.target.value)}>
            {runnerOptions.map((r) => <option key={r.id} value={r.id}>{r.displayName}</option>)}
          </select>
        </div>
      )}

      {(runnerModels.length > 0 || effectiveRunner) && (
        <ModelSelector models={runnerModels} runner={effectiveRunner || undefined} currentModel={effectiveModel}
          configuredProviders={configuredProviders} modelApiMapping={modelApiMapping}
          onChange={(assignment) => setModel({ runner: effectiveRunner, assignment })} />
      )}

      {modes.length > 0 && (
        <div className="model-selector">
          <label htmlFor="new-task-mode">Mode</label>
          <select className="ow-select" id="new-task-mode" value={effectiveMode} onChange={(e) => setMode(e.target.value)}>
            <option value="">Runner default</option>
            {modes.map((m) => <option key={m.id} value={m.id} disabled={!!m.unavailable}>{m.label}: {m.unavailable ?? m.description}</option>)}
          </select>
        </div>
      )}

      <div className="task-add-deps">
        <label>Depends on</label>
        <DependencyPicker candidates={candidates} selected={dependencies} onChange={setDependencies} />
      </div>

      <div className="task-add-actions">
        <button className="btn-accept" onClick={submit} disabled={!title.trim()}>Add task</button>
        <button className="btn-reject" onClick={reset}>Cancel</button>
      </div>
    </div>
  );
}
