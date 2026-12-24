import React, { forwardRef, useEffect, useId, useState } from 'react';
import type { GlobalRunSettings, SupervisorLevel } from '@ordewell/core';
import { NOT_A_TREE_BUDGET, SHAPE_LIMITS, SUBPLANNER_ACCOUNTING, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUGGESTED_TREE_BUDGET, SUPERVISOR_LEVEL_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, TREE_BUDGET_BUYS, TREE_BUDGET_SUGGESTION, TREE_BUDGET_UNIT, USE_SUGGESTED_BUDGET, keptDelegationBudget, parallelHint, supervisorPausedLine, parseCount, parseTreeBudget, treeBudgetField, treeBudgetHint, treeBudgetWarning, treeTokens } from '@ordewell/core/plan-utils';
import { useDelegationOffered } from '../delegationOffered';
import type { SettingsChange } from '../../shared/protocol';

export interface RunSettingsValue {
  autonomous: boolean;
  run: GlobalRunSettings;
  maxParallel: number;
  /** Whether the host's daemon offers delegation (ADR-0056 M9); a webview cannot read it itself. */
  delegationOffered?: boolean;
  /** Whether a change of Subplanners still waits for the user's next message to reach the planner. */
  delegationPending?: boolean;
}

interface PillOption<T> {
  label: string;
  value: T;
  hint: string;
}

function PillRow<T>({ label, options, current, onPick }: { label: string; options: PillOption<T>[]; current: T; onPick(value: T): void }) {
  const hint = options.find((o) => o.value === current)?.hint;
  return (
    <div className="run-setting">
      <span className="run-setting-label">{label}</span>
      <div className="run-setting-pills" role="group" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.label}
            type="button"
            className={`planner-pill ${o.value === current ? 'active' : ''}`}
            aria-pressed={o.value === current}
            onClick={() => { if (o.value !== current) onPick(o.value); }}
          >
            {o.label}
          </button>
        ))}
      </div>
      {hint && <div className="run-setting-hint">{hint}</div>}
    </div>
  );
}

/**
 * A whole number at least `min`, sent on Enter or blur. Anything else stays in
 * the box marked invalid and is never sent; the host's next answer replaces it.
 */
function NumberRow({ label, value, min, max, hint, host, onCommit }: { label: string; value: number; min: number; max?: number; hint(n: number): string; host: RunSettingsValue; onCommit(n: number): void }) {
  const id = useId();
  const [draft, setDraft] = useState(String(value));
  // Keyed on the host's whole answer, not the number: a refused change comes back with the same value.
  useEffect(() => setDraft(String(value)), [host, value]);
  const counted = parseCount(draft.trim(), min);
  const parsed = counted !== null && (max === undefined || counted <= max) ? counted : null;
  const commit = (): void => {
    if (parsed !== null && parsed !== value) onCommit(parsed);
  };
  return (
    <div className="run-setting">
      <label className="run-setting-label" htmlFor={id}>{label}</label>
      <div>
        <input
          id={id}
          type="number"
          className="run-setting-number"
          min={min}
          max={max}
          step={1}
          value={draft}
          aria-invalid={parsed === null}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
          onBlur={commit}
        />
      </div>
      <div className="run-setting-hint">{parsed === null ? (max === undefined ? `A whole number of ${min} or more.` : `A whole number from ${min} to ${max}.`) : hint(parsed)}</div>
    </div>
  );
}

/** A box for a tree budget, in millions of tokens; the caller keeps the text and says what it comes to. */
function BudgetBox({ id, text, invalid, onText, onKey, onBlur }: { id: string; text: string; invalid: boolean; onText(text: string): void; onKey(key: string): void; onBlur?(): void }) {
  return (
    <>
      <input
        id={id}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        className="run-setting-number"
        value={text}
        aria-invalid={invalid}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => onKey(e.key)}
        onBlur={onBlur}
      />
      {' '}<span className="run-setting-hint">{TREE_BUDGET_UNIT}</span>{' '}
    </>
  );
}

/** Beside a budget warned of: core's suggestion in one click. A saved budget is never raised without it. */
function UseSuggestedBudget({ budget, onUse }: { budget: number; onUse(tokens: number): void }) {
  if (treeBudgetWarning(budget) === null) return null;
  // Pressed without taking focus: leaving the box would first send the budget this replaces.
  return (
    <div className="run-setting-hint">
      <button type="button" className="planner-pill" onMouseDown={(e) => e.preventDefault()} onClick={() => onUse(SUGGESTED_TREE_BUDGET)}>{USE_SUGGESTED_BUDGET}</button>
    </div>
  );
}

/** The budget of a tree already on, sent on Enter or blur as a {@link NumberRow} is. */
function BudgetRow({ value, host, onCommit }: { value: number; host: RunSettingsValue; onCommit(tokens: number): void }) {
  const id = useId();
  const [draft, setDraft] = useState(treeBudgetField(value));
  useEffect(() => setDraft(treeBudgetField(value)), [host, value]);
  const parsed = parseTreeBudget(draft);
  const commit = (): void => {
    if (parsed === null) return;
    setDraft(treeBudgetField(parsed));
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <div className="run-setting">
      <label className="run-setting-label" htmlFor={id}>Tree budget</label>
      <div><BudgetBox id={id} text={draft} invalid={parsed === null} onText={setDraft} onKey={(key) => { if (key === 'Enter') commit(); }} onBlur={commit} /></div>
      <div className="run-setting-hint">{parsed === null ? NOT_A_TREE_BUDGET : `${treeBudgetHint(parsed)} ${TREE_BUDGET_BUYS} ${SUBPLANNER_ACCOUNTING}`}</div>
      <UseSuggestedBudget budget={parsed ?? value} onUse={(tokens) => { setDraft(treeBudgetField(tokens)); onCommit(tokens); }} />
    </div>
  );
}

/**
 * The first Subplanners budget, which only the user can confirm: a box that
 * offers core's suggestion and two explicit buttons, with no blur that could
 * send one. Nothing leaves the webview until Turn on; Cancel leaves the
 * setting Off.
 */
function FirstBudget({ onTurnOn, onCancel }: { onTurnOn(tokens: number): void; onCancel(): void }) {
  const id = useId();
  const [draft, setDraft] = useState(treeBudgetField(SUGGESTED_TREE_BUDGET));
  const parsed = parseTreeBudget(draft);
  const turnOn = (): void => { if (parsed !== null) onTurnOn(parsed); };
  return (
    <div className="run-setting">
      <label className="run-setting-label" htmlFor={id}>Tree budget</label>
      <div>
        <BudgetBox id={id} text={draft} invalid={draft.trim() !== '' && parsed === null} onText={setDraft} onKey={(key) => { if (key === 'Enter') turnOn(); else if (key === 'Escape') onCancel(); }} />
        <button type="button" className="planner-pill" disabled={parsed === null} onClick={turnOn}>Turn on</button>
        <button type="button" className="planner-pill" onClick={onCancel}>Cancel</button>
      </div>
      <div className="run-setting-hint">{parsed === null && draft.trim() !== '' ? NOT_A_TREE_BUDGET : `${parsed === null ? 'Enter what the whole tree may spend.' : treeBudgetHint(parsed)} ${TREE_BUDGET_SUGGESTION} ${SUBPLANNER_ACCOUNTING}`}</div>
      <UseSuggestedBudget budget={parsed ?? 0} onUse={(tokens) => setDraft(treeBudgetField(tokens))} />
    </div>
  );
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const AUTONOMY: PillOption<boolean>[] = [
  { label: 'Full', value: true, hint: 'Agents run in their autonomous mode, with no permission prompts.' },
  { label: 'Guarded', value: false, hint: 'Agents run in their safe mode and ask before risky actions.' },
];

const SUPERVISOR_HINT: Record<SupervisorLevel, string> = {
  off: 'The planner does nothing while a run is going.',
  watch: 'The planner reads the run and leaves you notes; it changes nothing.',
  act: 'The planner runs, stops and retries tasks and edits the plan for you.',
};
const SUPERVISOR: PillOption<SupervisorLevel>[] = (['off', 'watch', 'act'] as const)
  .map((value) => ({ label: SUPERVISOR_LEVEL_LABEL[value], value, hint: SUPERVISOR_HINT[value] }));

const AUTOMERGE: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: 'Merge at merge gates and at the end of a run without asking.' },
  { label: 'Off', value: false, hint: 'Wait for you at every merge.' },
];

// Both sides say what the setting is, so the hint does not change under the click; the host asks to confirm turning it on.
const SUBPLANNER_HINT = `${SUBPLANNER_SCOPE} ${SUBPLANNER_CHILD} Turning it on asks you to confirm.`;
const SUBPLANNERS: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: SUBPLANNER_HINT },
  { label: 'Off', value: false, hint: SUBPLANNER_HINT },
];

// Both sides say what the setting is, so the hint does not change under the click.
const TASK_CONNECTORS_TEXT = `${TASK_CONNECTORS_LABEL}. ${TASK_CONNECTORS_HINT} It applies to every session.`;
const TASK_CONNECTORS: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: TASK_CONNECTORS_TEXT },
  { label: 'Off', value: false, hint: TASK_CONNECTORS_TEXT },
];

const AUTORUN: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: 'A plan the planner submits starts at once.' },
  { label: 'Off', value: false, hint: 'Each plan waits for you to press Execute.' },
];

/** The Settings panel's Run block (ADR-0030): every run setting one click away, each saved by the host as it changes. */
interface RunSettingsRowsProps {
  value: RunSettingsValue;
  /** Why the open run's supervisor stopped, if it did. */
  supervisorStopped?: string;
  /** When the pause the wake-up rate guard began ends, if one is under way. */
  supervisorPausedUntil?: number;
  onChange(change: SettingsChange): void;
}

const RunSettingsBlock = forwardRef<HTMLElement, RunSettingsRowsProps & { expanded: boolean; onToggle(): void }>(function RunSettingsBlock({ value, supervisorStopped, supervisorPausedUntil, expanded, onToggle, onChange }, ref) {
  const { run } = value;
  const offered = useDelegationOffered();
  const summary = [
    value.autonomous ? 'Full' : 'Guarded',
    `Supervisor: ${SUPERVISOR_LEVEL_LABEL[run.supervisorLevel]}`,
    `Automerge ${run.mergeAtGatesAutomatically ? 'on' : 'off'}`,
    `Autorun ${run.autorun ? 'on' : 'off'}`,
    `${value.maxParallel} parallel`,
    ...(offered && run.delegationTokens > 0 ? ['Subplanners on'] : []),
  ].join(' · ');
  return (
    <section ref={ref} tabIndex={-1} className="setup-block run-settings" aria-label="Run">
      <div className="run-settings-head">
        <button type="button" className="run-settings-toggle" aria-expanded={expanded} onClick={onToggle}>
          <span className="setup-block-title">Run</span>
          <span className={`setup-panel-chevron${expanded ? '' : ' collapsed'}`}>
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
              <path d="M2 4L5.5 7.5L9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </button>
        {/* Beside the toggle, not inside it, so the button is still named just "Run". */}
        {!expanded && <div className="setup-panel-summary run-settings-summary">{summary}</div>}
      </div>
      {expanded && <RunSettingsRows value={value} supervisorStopped={supervisorStopped} supervisorPausedUntil={supervisorPausedUntil} onChange={onChange} />}
    </section>
  );
});

function RunSettingsRows({ value, supervisorStopped, supervisorPausedUntil, onChange }: RunSettingsRowsProps) {
  const offered = useDelegationOffered();
  const { run } = value;
  const on = run.delegationTokens > 0;
  const kept = keptDelegationBudget(run);
  const [firstBudget, setFirstBudget] = useState(false);
  return (
    <>
      <div className="setup-block-hint">Supervisor, automerge and autorun apply to this session; your last change is the default for new ones.</div>
      <div className="setup-block-hint run-settings-scope-note">Autonomy and Parallel tasks apply to every session.</div>
      <PillRow label="Autonomy" options={AUTONOMY} current={value.autonomous} onPick={(autonomous) => onChange({ autonomous })} />
      <PillRow label="Supervisor" options={SUPERVISOR} current={run.supervisorLevel} onPick={(supervisorLevel) => onChange({ run: { supervisorLevel } })} />
      {supervisorStopped !== undefined && (
        // The pill already chosen sends nothing, so the button does.
        <div className="run-setting">
          <div className="run-setting-hint run-setting-stopped">
            <span>Stopped for this run: {supervisorStopped}</span>
            <button type="button" className="planner-pill" onClick={() => onChange({ run: { supervisorLevel: run.supervisorLevel } })}>Turn back on</button>
          </div>
        </div>
      )}
      {supervisorStopped === undefined && supervisorPausedUntil !== undefined && (
        // Any level the user sets ends the pause, the one it paused at included.
        <div className="run-setting">
          <div className="run-setting-hint run-setting-stopped">
            <span>{supervisorPausedLine(supervisorPausedUntil)}</span>
            <button type="button" className="planner-pill" onClick={() => onChange({ run: { supervisorLevel: run.supervisorLevel } })}>Resume now</button>
          </div>
        </div>
      )}
      {run.supervisorLevel !== 'off' && (
        <NumberRow
          label="Supervisor retries" value={run.supervisorRetryLimit} min={0} host={value}
          hint={(n) => (n === 0 ? 'Never retry a task.' : `Retry one task up to ${plural(n, 'time', 'times')}.`)}
          onCommit={(supervisorRetryLimit) => onChange({ run: { supervisorRetryLimit } })}
        />
      )}
      <PillRow label="Automerge" options={AUTOMERGE} current={run.mergeAtGatesAutomatically} onPick={(mergeAtGatesAutomatically) => onChange({ run: { mergeAtGatesAutomatically } })} />
      <PillRow label="Autorun" options={AUTORUN} current={run.autorun} onPick={(autorun) => onChange({ run: { autorun } })} />
      <NumberRow
        label="Parallel tasks" value={value.maxParallel} min={1} host={value}
        hint={(n) => parallelHint(n, offered)}
        onCommit={(maxParallel) => onChange({ maxParallel })}
      />
      {/* Absent from a host older than the setting, which loads them whatever is chosen here. */}
      {run.tasksUseClaudeAiConnectors !== undefined && (
        <PillRow label="Task connectors" options={TASK_CONNECTORS} current={run.tasksUseClaudeAiConnectors} onPick={(tasksUseClaudeAiConnectors) => onChange({ run: { tasksUseClaudeAiConnectors } })} />
      )}
      {/* Offered where the daemon says so (ADR-0056 M9); its budget is the user's to set. */}
      {offered && (
        <>
          <div className="setup-block-hint run-settings-scope-note">{SUBPLANNER_APPLIES}</div>
          {value.delegationPending && <div className="setup-block-hint" role="status">{SUBPLANNER_PENDING_HINT}</div>}
          <PillRow
            label="Subplanners" options={SUBPLANNERS} current={firstBudget || on}
            onPick={(turnOn) => {
              if (!turnOn) return firstBudget ? setFirstBudget(false) : onChange({ run: { delegationTokens: 0 } });
              // The budget the user kept brings it back; with none kept, only the user can say one.
              return kept === null ? setFirstBudget(true) : onChange({ run: { delegationTokens: kept } });
            }}
          />
          {!on && !firstBudget && kept !== null && (
            <div className="run-setting">
              <div className="run-setting-hint">Turning it on again uses the {treeTokens(kept)} you kept for a tree.{treeBudgetWarning(kept) && ` ${treeBudgetWarning(kept)}`}</div>
              <UseSuggestedBudget budget={kept} onUse={(delegationTokens) => onChange({ run: { delegationTokens } })} />
            </div>
          )}
          {firstBudget && !on && (
            <FirstBudget
              onCancel={() => setFirstBudget(false)}
              onTurnOn={(delegationTokens) => { setFirstBudget(false); onChange({ run: { delegationTokens } }); }}
            />
          )}
          {on && (
            <BudgetRow value={run.delegationTokens} host={value} onCommit={(delegationTokens) => onChange({ run: { delegationTokens } })} />
          )}
          {on && (
            <>
              <NumberRow
                label="Depth" value={run.delegationDepth} min={1} max={SHAPE_LIMITS.depth.hard} host={value}
                hint={(n) => `Child plans may open up to ${plural(n, 'level', 'levels')} below your plan, at most ${SHAPE_LIMITS.depth.hard}.`}
                onCommit={(delegationDepth) => onChange({ run: { delegationDepth } })}
              />
              <NumberRow
                label="Delegated tasks per plan" value={run.delegatedTasksPerPlan} min={1} max={SHAPE_LIMITS.delegatedTasks.hard} host={value}
                hint={(n) => `Any one plan may hand up to ${plural(n, 'task', 'tasks')} to subplanners, at most ${SHAPE_LIMITS.delegatedTasks.hard}.`}
                onCommit={(delegatedTasksPerPlan) => onChange({ run: { delegatedTasksPerPlan } })}
              />
              <NumberRow
                label="Tasks per child plan" value={run.tasksPerChildPlan} min={1} max={SHAPE_LIMITS.tasksPerPlan.hard} host={value}
                hint={(n) => `A child plan may hold up to ${plural(n, 'task', 'tasks')}, at most ${SHAPE_LIMITS.tasksPerPlan.hard}. Your own plan has no such limit.`}
                onCommit={(tasksPerChildPlan) => onChange({ run: { tasksPerChildPlan } })}
              />
            </>
          )}
        </>
      )}
    </>
  );
}

export default RunSettingsBlock;
