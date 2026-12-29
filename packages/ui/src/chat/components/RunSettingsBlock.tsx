import React, { forwardRef, useEffect, useId, useState } from 'react';
import type { GlobalRunSettings, SupervisorLevel } from '@ordewell/core';
import { TRACE_DEFAULTS, TRACE_LABEL, DEPTH_LIMIT, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUPERVISOR_LEVEL_LABEL, TASK_CONNECTORS_HINT, parallelHint, supervisorPausedLine, parseCount, turnSubplannersOn } from '@ordewell/core/plan-utils';
import { AUTONOMY, AUTORUN_HINT, MERGE_AT_GATES_HINT, retriesHint, SUPERVISOR_HINT, SUPERVISOR_LEVELS } from '../../design/runSettings';
import { perTokenLine } from '@ordewell/core/plan-utils';
import { SubplannerLimit } from '../../design/SubplannerLimit';
import { useDelegationOffered } from '../delegationOffered';
import { TracePath } from '../../design/TracePath';
import type { SettingsChange } from '../../shared/protocol';

export interface RunSettingsValue {
  autonomous: boolean;
  run: GlobalRunSettings;
  maxParallel: number;
  traces?: import('@ordewell/core').TraceSettings;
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
function NumberRow({ label, value, min, max, emptyDefault, hint, host, onCommit }: { label: string; value: number; min: number; max?: number; emptyDefault?: number; hint(n: number): string; host: RunSettingsValue; onCommit(n: number): void }) {
  const id = useId();
  const [draft, setDraft] = useState(String(value));
  // Keyed on the host's whole answer, not the number: a refused change comes back with the same value.
  useEffect(() => setDraft(String(value)), [host, value]);
  const counted = draft === '' && emptyDefault !== undefined ? emptyDefault : parseCount(draft.trim(), min);
  const parsed = counted !== null && (max === undefined || counted <= max) ? counted : null;
  const commit = (): void => {
    if (draft === '' && emptyDefault !== undefined) setDraft(String(emptyDefault));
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

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const SUPERVISOR: PillOption<SupervisorLevel>[] = SUPERVISOR_LEVELS
  .map((value) => ({ label: SUPERVISOR_LEVEL_LABEL[value], value, hint: SUPERVISOR_HINT[value] }));

const AUTOMERGE: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: MERGE_AT_GATES_HINT },
  { label: 'Off', value: false, hint: 'Merges wait for you.' },
];

// Both sides say what the setting is, so the hint does not change under the click; the host asks to confirm turning it on.
const SUBPLANNER_HINT = `${SUBPLANNER_SCOPE} ${SUBPLANNER_CHILD} Turning it on asks you to confirm.`;
const SUBPLANNERS: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: SUBPLANNER_HINT },
  { label: 'Off', value: false, hint: SUBPLANNER_HINT },
];

// Both sides say what the setting is, so the hint does not change under the click.
const TASK_CONNECTORS: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: TASK_CONNECTORS_HINT },
  { label: 'Off', value: false, hint: TASK_CONNECTORS_HINT },
];

const AUTORUN: PillOption<boolean>[] = [
  { label: 'On', value: true, hint: AUTORUN_HINT },
  { label: 'Off', value: false, hint: 'Plans wait for you to run them.' },
];

/** The Settings panel's Run block (ADR-0030): every run setting one click away, each saved by the host as it changes. */
interface RunSettingsRowsProps {
  value: RunSettingsValue;
  /** The names of the runners switched on that may be billed per token (ADR-0055 D22). */
  perToken?: readonly string[];
  /** Why the open run's supervisor stopped, if it did. */
  supervisorStopped?: string;
  /** When the pause the wake-up rate guard began ends, if one is under way. */
  supervisorPausedUntil?: number;
  onChange(change: SettingsChange): void;
}

const RunSettingsBlock = forwardRef<HTMLElement, RunSettingsRowsProps & { expanded: boolean; onToggle(): void }>(function RunSettingsBlock({ value, perToken, supervisorStopped, supervisorPausedUntil, expanded, onToggle, onChange }, ref) {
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
      {expanded && <RunSettingsRows value={value} perToken={perToken} supervisorStopped={supervisorStopped} supervisorPausedUntil={supervisorPausedUntil} onChange={onChange} />}
    </section>
  );
});

function RunSettingsRows({ value, perToken = [], supervisorStopped, supervisorPausedUntil, onChange }: RunSettingsRowsProps) {
  const offered = useDelegationOffered();
  const { run } = value;
  const on = run.delegationTokens > 0;
  return (
    <>
      <div className="setup-block-hint">Supervisor, automerge and autorun apply to this session and new ones.</div>
      <div className="setup-block-hint run-settings-scope-note">{run.tasksUseClaudeAiConnectors === undefined ? 'Autonomy and Parallel tasks' : 'Autonomy, Parallel tasks and Task connectors'} apply to every session.</div>
      <PillRow label="Autonomy" options={[...AUTONOMY]} current={value.autonomous} onPick={(autonomous) => onChange({ autonomous })} />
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
          hint={retriesHint}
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
      {value.traces && <PillRow label={TRACE_LABEL} current={value.traces.enabled}
        options={[{ label: 'On', value: true, hint: '' }, { label: 'Off', value: false, hint: '' }]}
        onPick={(enabled) => onChange({ traces: { enabled } })} />}
      {value.traces?.enabled && <>
        <NumberRow label="Port" value={value.traces.port} min={1} max={65535} emptyDefault={TRACE_DEFAULTS.port}
          host={value} hint={() => 'Receiver on 127.0.0.1'} onCommit={(port) => onChange({ traces: { port } })} />
        <div className="run-setting">
          <TracePath value={value.traces.path} onChange={(path) => onChange({ traces: { path } })} />
        </div>
      </>}
      {/* Absent from a host older than the setting, which loads them whatever is chosen here. */}
      {run.tasksUseClaudeAiConnectors !== undefined && (
        <PillRow label="Task connectors" options={TASK_CONNECTORS} current={run.tasksUseClaudeAiConnectors} onPick={(tasksUseClaudeAiConnectors) => onChange({ run: { tasksUseClaudeAiConnectors } })} />
      )}
      {/* Offered where the daemon says so (ADR-0056 M9); its limit is the user's to set. */}
      {offered && (
        <>
          <div className="setup-block-hint run-settings-scope-note">{SUBPLANNER_APPLIES}</div>
          {value.delegationPending && <div className="setup-block-hint" role="status">{SUBPLANNER_PENDING_HINT}</div>}
          <PillRow
            label="Subplanners" options={SUBPLANNERS} current={on}
            onPick={(turnOn) => onChange({ run: turnOn ? turnSubplannersOn(run) : { delegationTokens: 0 } })}
          />
          {perToken.length > 0 && <div className="setup-block-hint">{perTokenLine(perToken)}</div>}
          {on && <SubplannerLimit run={run} onChange={(change) => onChange({ run: change })} />}
          {on && (
            <NumberRow
              label="Depth" value={run.delegationDepth} min={1} max={DEPTH_LIMIT.hard} host={value}
              hint={(n) => `Child plans may open up to ${plural(n, 'level', 'levels')} below your plan, at most ${DEPTH_LIMIT.hard}.`}
              onCommit={(delegationDepth) => onChange({ run: { delegationDepth } })}
            />
          )}
        </>
      )}
    </>
  );
}

export default RunSettingsBlock;
