import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TaskModelAssignment } from '@ordewell/core';
import { AGENT_DEFAULT_MODEL, NO_PLANNER_MODEL, orderByChoice, parallelHint, SUPERVISOR_LEVEL_LABEL, supervisorPausedLine } from '@ordewell/core/plan-utils';
import { ChevronLeft } from 'lucide-react';
import { runnersOn, type HostState } from '../chat/hostState';
import { plannerModelsOf, READY_CHOICE, runnerChoicesOf } from '../chat/plannerView';
import { effortLabel, modelLabel } from '../design/assignment';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import {
  AUTONOMY, AUTORUN_HINT, MERGE_AT_GATES_HINT, MERGE_AT_GATES_LABEL, PLANNER_HINT, retriesHint, RUNNERS_HINT, SUPERVISOR_HINT, SUPERVISOR_LEVELS,
} from '../design/runSettings';
import type { SettingsChange } from '../shared/protocol';
import { ChoiceField, ModelFields, SelectField, StepField, SwitchField } from './fields';
import type { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneTransport } from './phoneTransport';
import { useSession } from './useSession';

/** Whether the computer can be asked now: a control pressed without it would only be refused. */
export function useConnected(transport: PhoneTransport): boolean {
  return useSyncExternalStore(transport.onConnected, () => transport.connected);
}

/** One change at a time: what is on its way holds the controls, and the computer's answer is what they show next. */
function useSaving(host: PhoneSessionHost): [boolean, (send: () => Promise<void>) => void] {
  const [saving, setSaving] = useState(0);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, [host]);
  return [saving > 0, (send) => {
    setSaving((n) => n + 1);
    void send().finally(() => { if (live.current) setSaving((n) => n - 1); });
  }];
}

let requests = 0;
const requestId = (): string => `phone-${requests += 1}`;

export const settingsKnown = (state: HostState): boolean => state.plannerKnown && state.runnersKnown;

/** Who plans and what runs, in one line. */
export function plannerLine(state: HostState): string {
  const { planner } = state;
  const { current } = plannerModelsOf(state);
  const backend = planner.backends.find((b) => b.id === planner.provider);
  const count = runnersOn(state).filter((id) => state.runnerList.some((r) => r.id === id)).length;
  return [
    backend?.label ?? planner.provider,
    ...(current ? [modelLabel(current)] : []),
    ...(current?.thinkingEffort ? [effortLabel(current.thinkingEffort)] : []),
    `${count} runner${count === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ');
}

/**
 * A session's settings in the Desktop app's words: its planner, its runners
 * and, once it is there, how its runs go. What a new session starts with is
 * chosen here too, held until it does.
 */
export function SettingsScreen({ host, transport, onBack, back }: { host: PhoneSessionHost; transport: PhoneTransport; onBack: () => void; back: string }): JSX.Element {
  const { state, readOnly } = useSession(host);
  const connected = useConnected(transport);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const off = !connected || readOnly;
  return (
    <div className="phone-task phone-settings">
      <header className="phone-task-head">
        <button type="button" className="phone-back" onClick={onBack}><ChevronLeft size={20} aria-hidden="true" />{back}</button>
        <h2 ref={heading} tabIndex={-1}>{host.started ? 'Session settings' : 'Planner and runners'}</h2>
      </header>
      {!connected && <p className="phone-notice" role="status">Settings can be changed once the computer is connected.</p>}
      {readOnly && <p className="phone-notice" role="note">Read only here: another Ordewell on the computer has this session open.</p>}
      <div className="phone-scroll phone-details">
        {settingsKnown(state)
          ? <><Planner host={host} state={state} off={off} /><Runners host={host} state={state} off={off} /></>
          : <Waiting host={host} state={state} />}
        {host.started && <Run host={host} state={state} off={off} />}
        <p className="phone-hint">API keys, accounts, skills, containers and phones are set up on the computer.</p>
      </div>
    </div>
  );
}

/** Until the computer has said which planners and runners it has, or why it did not. */
export function Waiting({ host, state }: { host: PhoneSessionHost; state: HostState }): JSX.Element {
  if (state.detectionError === null) return <LoadingState label="Reading the planner and runners…" />;
  return (
    <div className="phone-empty" role="alert">
      <p>The planner and runners could not be read: {state.detectionError}</p>
      <Button onClick={() => { void host.handle({ type: 'refreshModels' }); }}>Try again</Button>
    </div>
  );
}

function Planner({ host, state, off }: { host: PhoneSessionHost; state: HostState; off: boolean }): JSX.Element {
  const [saving, save] = useSaving(host);
  const [asked, setAsked] = useState<string>();
  const { planner } = state;
  const choices = runnerChoicesOf(state);
  const choiceOf = (b: (typeof planner.backends)[number]) => (b.kind === 'harness' ? choices[b.runner ?? b.id] : undefined) ?? READY_CHOICE;
  const offered = orderByChoice(planner.backends.filter((b) => b.usable || b.id === planner.provider), choiceOf);
  const active = planner.backends.find((b) => b.id === planner.provider);
  const models = plannerModelsOf(state);
  const loading = state.modelDiscovery?.state === 'loading';
  const failed = planner.runner ? state.plannerDiscoveryErrors[planner.runner] ?? state.runnerDiscoveryErrors[planner.runner] : state.modelDiscoveryErrors[planner.provider];
  const unassigned = planner.runner && state.plannerDiscoveryErrors[planner.runner] ? NO_PLANNER_MODEL
    : active?.kind === 'harness' ? AGENT_DEFAULT_MODEL[0]!.toUpperCase() + AGENT_DEFAULT_MODEL.slice(1) : 'Choose a model';
  return (
    <section aria-label="Planner" aria-busy={saving}>
      <h3>Planner</h3>
      <SelectField label="Planner" value={asked ?? planner.provider} disabled={off || saving} hint={PLANNER_HINT} onPick={(provider) => {
        setAsked(provider);
        save(() => host.handle({ type: 'setPlanner', provider, requestId: requestId() }).finally(() => setAsked(undefined)));
      }}>
        {!active && <option value={planner.provider}>{planner.provider || 'None'}</option>}
        {offered.map((b) => {
          const choice = choiceOf(b);
          const blocked = !b.usable || choice.blocksNewChoice;
          const why = choice.text || (b.usable ? '' : b.reason);
          return <option key={b.id} value={b.id} disabled={blocked && b.id !== planner.provider}>{b.label}{blocked && why ? `: ${why}` : ''}</option>;
        })}
      </SelectField>
      {/* Another planner's models are no choice for the one being switched to. */}
      {asked === undefined && (
        <ModelFields
          label="Planner model" models={models.choices} current={models.current} unassigned={unassigned} disabled={off || saving}
          hint={models.refused ?? (!loading && models.offered.length === 0 && failed ? failed : undefined)}
          onPick={(assignment: TaskModelAssignment) => save(() => host.handle({ type: 'setPlannerModel', provider: planner.provider, modelId: assignment.modelId, effort: assignment.thinkingEffort }))}
        />
      )}
      {(asked !== undefined || (loading && models.offered.length === 0)) && <LoadingState inline label="Loading models…" />}
    </section>
  );
}

function Runners({ host, state, off }: { host: PhoneSessionHost; state: HostState; off: boolean }): JSX.Element {
  // Each runner's own switch waits for its own answer.
  const [asked, setAsked] = useState<Readonly<Record<string, boolean>>>({});
  const on = new Set(runnersOn(state));
  const choices = runnerChoicesOf(state);
  const flip = (id: string, enabled: boolean): void => {
    setAsked((current) => ({ ...current, [id]: enabled }));
    void host.handle({ type: 'setRunnerEnabled', runnerId: id, enabled, requestId: requestId() }).finally(() => {
      setAsked(({ [id]: _answered, ...rest }) => rest);
    });
  };
  return (
    <section aria-label="Runners">
      <h3>Runners</h3>
      <p className="phone-hint">{RUNNERS_HINT}</p>
      {state.runnerList.length === 0 && <p>No runner is set up on the computer yet.</p>}
      {orderByChoice(state.runnerList, (r) => choices[r.id] ?? READY_CHOICE).map((runner) => {
        const choice = choices[runner.id];
        const blocked = choice?.blocksNewChoice === true;
        const checked = asked[runner.id] ?? on.has(runner.id);
        return (
          <SwitchField
            key={runner.id} label={runner.displayName} checked={checked}
            // One that cannot run may still be switched off.
            disabled={off || runner.id in asked || (blocked && !checked)}
            hint={blocked ? `${choice.text ?? 'Not available'}. Set it up on the computer.` : choice?.text}
            onChange={(enabled) => flip(runner.id, enabled)}
          />
        );
      })}
    </section>
  );
}

/** How a run is started, watched and merged. What has Ordewell ask less is confirmed by the host before it is sent. */
function Run({ host, state, off }: { host: PhoneSessionHost; state: HostState; off: boolean }): JSX.Element {
  const [saving, save] = useSaving(host);
  const settings = state.runSettings;
  if (!settings) return <section aria-label="Run"><h3>Run</h3><LoadingState inline label="Reading the run settings…" /></section>;
  const { run } = settings;
  const disabled = off || saving;
  const change = (next: SettingsChange): void => save(() => host.handle({ type: 'changeSettings', change: next }));
  const { unsupervised, pausedUntil } = state.plan?.runSettings ?? {};
  const again = (): void => change({ run: { supervisorLevel: run.supervisorLevel } });
  return (
    <section aria-label="Run" aria-busy={saving}>
      <h3>Run</h3>
      <p className="phone-hint">How a run is started, watched and merged. Autonomy and Parallel tasks apply to every session on the computer; the rest to this one, and to the next new one.</p>
      <ChoiceField label="Autonomy" options={AUTONOMY} value={settings.autonomous} disabled={disabled} onPick={(autonomous) => change({ autonomous })} />
      <ChoiceField label="Supervisor" options={SUPERVISOR_LEVELS.map((value) => ({ value, label: SUPERVISOR_LEVEL_LABEL[value], hint: SUPERVISOR_HINT[value] }))} value={run.supervisorLevel} disabled={disabled} onPick={(supervisorLevel) => change({ run: { supervisorLevel } })} />
      {unsupervised !== undefined && <p className="phone-hint">Stopped for this run: {unsupervised} <Button disabled={disabled} onClick={again}>Turn back on</Button></p>}
      {unsupervised === undefined && pausedUntil !== undefined && <p className="phone-hint">{supervisorPausedLine(pausedUntil)} <Button disabled={disabled} onClick={again}>Resume now</Button></p>}
      {run.supervisorLevel !== 'off' && (
        <StepField label="Supervisor retries" value={run.supervisorRetryLimit} min={0} disabled={disabled} hint={retriesHint(run.supervisorRetryLimit)} onChange={(supervisorRetryLimit) => change({ run: { supervisorRetryLimit } })} />
      )}
      <SwitchField label={MERGE_AT_GATES_LABEL} checked={run.mergeAtGatesAutomatically} disabled={disabled} hint={MERGE_AT_GATES_HINT} onChange={(mergeAtGatesAutomatically) => change({ run: { mergeAtGatesAutomatically } })} />
      <SwitchField label="Autorun" checked={run.autorun} disabled={disabled} hint={AUTORUN_HINT} onChange={(autorun) => change({ run: { autorun } })} />
      <StepField label="Parallel tasks" value={settings.maxParallel} min={1} disabled={disabled} hint={parallelHint(settings.maxParallel, settings.delegationOffered === true)} onChange={(maxParallel) => change({ maxParallel })} />
    </section>
  );
}
