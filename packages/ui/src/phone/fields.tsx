import { useId } from 'react';
import type { DiscoveredModel, TaskModelAssignment } from '@ordewell/core';
import { clampThinkingEffort } from '@ordewell/core/plan-utils';
import { Button } from '../design/Button';

/*
 * The phone's form controls. The system's own picker and switch, since they
 * are what a finger, VoiceOver and the largest text sizes already know.
 */

export function SelectField({ label, value, disabled, hint, onPick, children }: {
  label: string; value: string; disabled?: boolean; hint?: string; onPick: (value: string) => void; children: React.ReactNode;
}): JSX.Element {
  const hintId = useId();
  return (
    <div className="phone-field">
      <label>
        <span className="phone-field-label">{label}</span>
        <select className="ow-select" value={value} disabled={disabled} aria-describedby={hint ? hintId : undefined} onChange={(event) => onPick(event.target.value)}>{children}</select>
      </label>
      {hint && <p className="phone-hint" id={hintId}>{hint}</p>}
    </div>
  );
}

/** Safari draws a checkbox with it as the system's switch; anywhere else it stays a checkbox. */
const AS_SWITCH = { switch: '' };

export function SwitchField({ label, mark, checked, disabled, hint, onChange }: { label: string; mark?: React.ReactNode; checked: boolean; disabled?: boolean; hint?: string; onChange: (checked: boolean) => void }): JSX.Element {
  const hintId = useId();
  return (
    <div className="phone-field">
      <label className="phone-switch">
        <span>{label}{mark && <> {mark}</>}</span>
        <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-describedby={hint ? hintId : undefined} onChange={(event) => onChange(event.target.checked)} {...AS_SWITCH} />
      </label>
      {hint && <p className="phone-hint" id={hintId}>{hint}</p>}
    </div>
  );
}

/** A small whole number, one step at a time: no keyboard over the page for it. */
export function StepField({ label, value, min, max = Infinity, disabled, hint, onChange }: { label: string; value: number; min: number; max?: number; disabled?: boolean; hint?: string; onChange: (value: number) => void }): JSX.Element {
  return (
    <div className="phone-field">
      <div className="phone-switch" role="group" aria-label={label}>
        <span>{label}</span>
        <span className="phone-step">
          <Button aria-label={`${label}: one fewer`} disabled={disabled || value <= min} onClick={() => onChange(value - 1)}>−</Button>
          <output aria-live="polite">{value}</output>
          <Button aria-label={`${label}: one more`} disabled={disabled || value >= max} onClick={() => onChange(value + 1)}>+</Button>
        </span>
      </div>
      {hint && <p className="phone-hint">{hint}</p>}
    </div>
  );
}

/**
 * A number typed on the system's number keyboard. That has no Return, so the
 * number is done with when the box is left, by the keyboard's Done or a tap
 * elsewhere. What is wrong with it is said beside it.
 */
export function NumberField({ label, unit, decimal, text, disabled, error, hint, onText, onDone }: {
  label: string; unit?: string; decimal?: boolean; text: string; disabled?: boolean; error: string | null; hint?: string; onText: (text: string) => void; onDone?: () => void;
}): JSX.Element {
  const id = useId();
  return (
    <div className="phone-field">
      <div className="phone-switch">
        <label htmlFor={id}>{label}</label>
        <span className="phone-number">
          <input
            id={id} type="text" inputMode={decimal ? 'decimal' : 'numeric'} autoComplete="off" spellCheck={false}
            value={text} disabled={disabled} aria-invalid={error !== null} aria-describedby={`${id}-error ${id}-hint`}
            onChange={(event) => onText(event.target.value)}
            onBlur={onDone}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
            // The keyboard takes the foot of the view once the box has the focus: keep the box above it.
            onFocus={(event) => { const box = event.currentTarget; window.addEventListener('resize', () => box.scrollIntoView({ block: 'nearest' }), { once: true }); }}
          />
          {unit && <span aria-hidden="true">{unit}</span>}
        </span>
      </div>
      {/* Read out when it can be: it changes with each key, and an alert would cut the typing off. */}
      <p className="phone-number-error" id={`${id}-error`} aria-live="polite">{error}</p>
      {hint && <p className="phone-hint" id={`${id}-hint`}>{hint}</p>}
    </div>
  );
}

/** Two or three choices side by side, the chosen one's hint under them. */
export function ChoiceField<T extends string | boolean>({ label, options, value, disabled, onPick }: {
  label: string; options: ReadonlyArray<{ label: string; value: T; hint?: string }>; value: T; disabled?: boolean; onPick: (value: T) => void;
}): JSX.Element {
  const hint = options.find((option) => option.value === value)?.hint;
  return (
    <div className="phone-field">
      <span className="phone-field-label" aria-hidden="true">{label}</span>
      <div className="phone-choice" role="group" aria-label={label}>
        {options.map((option) => (
          <button key={option.label} type="button" aria-pressed={option.value === value} disabled={disabled} onClick={() => { if (option.value !== value) onPick(option.value); }}>{option.label}</button>
        ))}
      </div>
      {hint && <p className="phone-hint">{hint}</p>}
    </div>
  );
}

/** A model with the thinking effort it takes: a planner's, or a task's. */
export function ModelFields({ label, models, current, unassigned, disabled, hint, onPick }: {
  label: string;
  /** In the order the computer lists them. */
  models: readonly DiscoveredModel[];
  current: TaskModelAssignment | undefined;
  /** What stands for no model picked. */
  unassigned: string;
  disabled?: boolean;
  hint?: string;
  onPick: (assignment: TaskModelAssignment) => void;
}): JSX.Element {
  const listed = models.find((model) => model.modelId === current?.modelId);
  const groups = new Map<string, DiscoveredModel[]>();
  for (const model of models) {
    const name = model.runnerProviderLabel || model.runnerProvider || '';
    groups.set(name, [...(groups.get(name) ?? []), model]);
  }
  const option = (model: DiscoveredModel): JSX.Element => <option key={model.modelId} value={model.modelId}>{model.modelLabel || model.modelId}</option>;
  const efforts = listed?.variants ?? [];
  const effort = efforts.some((variant) => variant.id === current?.thinkingEffort) ? current?.thinkingEffort ?? '' : '';
  return (
    <>
      <SelectField label={label} value={current?.modelId ?? ''} disabled={disabled || (models.length === 0)} hint={hint} onPick={(id) => {
        const model = models.find((candidate) => candidate.modelId === id);
        if (model) onPick({ modelId: model.modelId, modelLabel: model.modelLabel, thinkingEffort: clampThinkingEffort(current?.thinkingEffort, model.variants), availableVariants: model.variants.map((v) => v.id) });
      }}>
        {!current && <option value="" disabled>{unassigned}</option>}
        {/* One the list does not hold is still what would run. */}
        {current && !listed && <option value={current.modelId}>{current.modelLabel || current.modelId}</option>}
        {groups.size > 1 ? [...groups].map(([name, members]) => <optgroup key={name} label={name || 'Other'}>{members.map(option)}</optgroup>) : models.map(option)}
      </SelectField>
      {current && listed && efforts.length > 0 && (
        <SelectField label="Thinking effort" value={effort} disabled={disabled} onPick={(id) => {
          onPick({ ...current, modelLabel: listed.modelLabel, thinkingEffort: (id || undefined) as TaskModelAssignment['thinkingEffort'], availableVariants: efforts.map((v) => v.id) });
        }}>
          <option value="">Default</option>
          {efforts.map((variant) => <option key={variant.id} value={variant.id}>{variant.label || variant.id}</option>)}
        </SelectField>
      )}
    </>
  );
}
