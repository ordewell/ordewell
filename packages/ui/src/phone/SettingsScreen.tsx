import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TaskModelAssignment } from '@ordewell/core';
import { AGENT_DEFAULT_MODEL, NO_PLANNER_MODEL, orderByChoice, parallelHint, SUPERVISOR_LEVEL_LABEL, supervisorPausedLine } from '@ordewell/core/plan-utils';
import { runnersOn, type HostState } from '../chat/hostState';
import { plannerModelsOf, READY_CHOICE, runnerChoicesOf } from '../chat/plannerView';
import { modelLabel } from '../design/assignment';
import { Button } from '../design/Button';
import { LoadingState } from '../design/LoadingState';
import {
  AUTONOMY, AUTORUN_HINT, MERGE_AT_GATES_HINT, MERGE_AT_GATES_LABEL, retriesHint, SUPERVISOR_HINT, SUPERVISOR_LEVELS,
} from '../design/runSettings';
import type { SettingsChange } from '../shared/protocol';
import { ChoiceField, ModelFields, SelectField, StepField, SwitchField } from './fields';
import type { PhoneSessionHost } from './phoneSessionHost';
import type { PhoneTransport } from './phoneTransport';
import { Subplanners } from './Subplanners';
import { useSaving, useSession } from './useSession';

/** Whether the computer can be asked now: a control pressed without it would only be refused. */
export function useConnected(transport: PhoneTransport): boolean {
  return useSyncExternalStore(transport.onConnected, () => transport.connected);
}

let requests = 0;
const requestId = (): string => `phone-${requests += 1}`;

export const settingsKnown = (state: HostState): boolean => state.plannerKnown && state.runnersKnown;

/** Who plans, in a word or two: the model, or the agent that picks its own. */
export function plannerLine(state: HostState): string {
  const { planner } = state;
  const { current } = plannerModelsOf(state);
  // Its name alone: a model no list has named goes by its id, which leads with its maker.
  if (current) return modelLabel(current)?.split('/').at(-1) ?? '';
  return planner.backends.find((b) => b.id === planner.provider)?.label ?? planner.provider;
}

/**
 * A session's settings in the Desktop app's words: its planner, its runners
 * and, once it is there, how its runs go. What a new session starts with is
 * chosen here too, held until it does.
 */
export function SettingsScreen({ host, transport }: { host: PhoneSessionHost; transport: PhoneTransport }): JSX.Element {
  const { state, readOnly } = useSession(host);
  const connected = useConnected(transport);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const off = !connected || readOnly;
  return (
    <div className="phone-task phone-settings phone-enters">
      {/* The app draws the title; this one is where a screen reader starts. */}
      <h2 className="visually-hidden" ref={heading} tabIndex={-1}>{host.started ? uiText("Session settings") : uiText("Planner and runners")}</h2>
      {!connected && <p className="phone-notice" role="status">{uiText("You can change these once the computer is connected.")}</p>}
      {readOnly && <p className="phone-notice" role="note">{uiText("This session is open in another window on the computer, so you can only read it here.")}</p>}
      <div className="phone-scroll phone-details">
        {settingsKnown(state)
          ? <><Planner host={host} state={state} off={off} /><Runners host={host} state={state} off={off} /></>
          : <Waiting host={host} state={state} />}
        {host.started && <Run host={host} state={state} off={off} />}
        {host.started && state.runSettings?.delegationOffered === true && <Subplanners host={host} settings={state.runSettings} off={off} />}
        <p className="phone-hint">{uiText("Keys, accounts and everything else are set up on the computer.")}</p>
      </div>
    </div>
  );
}

/** Until the computer has said which planners and runners it has, or why it did not. */
export function Waiting({ host, state }: { host: PhoneSessionHost; state: HostState }): JSX.Element {
  if (state.detectionError === null) return <LoadingState label={uiText("Reading the settings…")} />;
  return (
    <div className="phone-empty" role="alert">
      <p>{uiText("The settings could not be read.")} {state.detectionError}</p>
      <Button onClick={() => { void host.handle({ type: 'refreshModels' }); }}>{uiText("Try again")}</Button>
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
    : active?.kind === 'harness' ? AGENT_DEFAULT_MODEL[0]!.toUpperCase() + AGENT_DEFAULT_MODEL.slice(1) : uiText("Choose a model");
  return (
    <section aria-label="Planner" aria-busy={saving}>
      <h3>{uiText('Planner')}</h3>
      <SelectField label={uiText("Plans with")} value={asked ?? planner.provider} disabled={off || saving} onPick={(provider) => {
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
          label={uiText("Model")} models={models.choices} current={models.current} unassigned={unassigned} disabled={off || saving}
          hint={models.refused ?? (!loading && models.offered.length === 0 && failed ? uiText("The list of models did not load. Check this planner on the computer.") : undefined)}
          onPick={(assignment: TaskModelAssignment) => save(() => host.handle({ type: 'setPlannerModel', provider: planner.provider, modelId: assignment.modelId, effort: assignment.thinkingEffort }))}
        />
      )}
      {(asked !== undefined || (loading && models.offered.length === 0)) && <LoadingState inline label={uiText("Loading models…")} />}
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
      <h3>{uiText('Runners')}</h3>
      <p className="phone-hint">{uiText("What this session’s tasks may run on.")}</p>
      {state.runnerList.length === 0 && <p>{uiText("No runner is set up on the computer yet.")}</p>}
      {orderByChoice(state.runnerList, (r) => choices[r.id] ?? READY_CHOICE).map((runner) => {
        const choice = choices[runner.id];
        const blocked = choice?.blocksNewChoice === true;
        const checked = asked[runner.id] ?? on.has(runner.id);
        return (
          <SwitchField
            key={runner.id} label={runner.displayName} checked={checked}
            // One that cannot run may still be switched off.
            disabled={off || runner.id in asked || (blocked && !checked)}
            hint={blocked ? uiText('{reason}. Set it up on the computer.', { reason: choice.text ?? uiText('Not available') }) : choice?.text}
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
  if (!settings) return <section aria-label={uiText("Run")}><h3>{uiText("Run")}</h3><LoadingState inline label={uiText("Reading the run settings…")} /></section>;
  const { run } = settings;
  const disabled = off || saving;
  const change = (next: SettingsChange): void => save(() => host.handle({ type: 'changeSettings', change: next }));
  const { unsupervised, pausedUntil } = state.plan?.runSettings ?? {};
  const again = (): void => change({ run: { supervisorLevel: run.supervisorLevel } });
  return (
    <section aria-label={uiText("Run")} aria-busy={saving}>
      <h3>{uiText("Run")}</h3>
      <p className="phone-hint">{uiText("Autonomy and Parallel tasks apply to every session on the computer.")}</p>
      <ChoiceField label={uiText("Autonomy")} options={AUTONOMY} value={settings.autonomous} disabled={disabled} onPick={(autonomous) => change({ autonomous })} />
      <ChoiceField label="Supervisor" options={SUPERVISOR_LEVELS.map((value) => ({ value, label: SUPERVISOR_LEVEL_LABEL[value], hint: SUPERVISOR_HINT[value] }))} value={run.supervisorLevel} disabled={disabled} onPick={(supervisorLevel) => change({ run: { supervisorLevel } })} />
      {unsupervised !== undefined && <p className="phone-hint">{uiText("Stopped for this run:")} {unsupervised} <Button disabled={disabled} onClick={again}>{uiText("Turn back on")}</Button></p>}
      {unsupervised === undefined && pausedUntil !== undefined && <p className="phone-hint">{supervisorPausedLine(pausedUntil)} <Button disabled={disabled} onClick={again}>{uiText("Resume now")}</Button></p>}
      {run.supervisorLevel !== 'off' && (
        <StepField label={uiText("Supervisor retries")} value={run.supervisorRetryLimit} min={0} disabled={disabled} hint={retriesHint(run.supervisorRetryLimit)} onChange={(supervisorRetryLimit) => change({ run: { supervisorRetryLimit } })} />
      )}
      <SwitchField label={MERGE_AT_GATES_LABEL} checked={run.mergeAtGatesAutomatically} disabled={disabled} hint={MERGE_AT_GATES_HINT} onChange={(mergeAtGatesAutomatically) => change({ run: { mergeAtGatesAutomatically } })} />
      <SwitchField label={uiText("Autorun")} checked={run.autorun} disabled={disabled} hint={AUTORUN_HINT} onChange={(autorun) => change({ run: { autorun } })} />
      <StepField label={uiText("Parallel tasks")} value={settings.maxParallel} min={1} disabled={disabled} hint={parallelHint(settings.maxParallel, settings.delegationOffered === true)} onChange={(maxParallel) => change({ maxParallel })} />
    </section>
  );
}
