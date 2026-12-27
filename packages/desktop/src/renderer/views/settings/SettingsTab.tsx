import { uiText } from '@ordewell/core/plan-utils';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, KeyRound, LogIn, RotateCw } from 'lucide-react';
import {
  AUTONOMY, AUTORUN_HINT, Button, EmptyState, Icon, LoadingState, MERGE_AT_GATES_LABEL, PLANNER_HINT, retriesHint, RUNNERS_HINT, SUPERVISOR_LEVELS,
} from '@ordewell/ui/design';
import type { DiscoveredModel, SettingsResponse, SupervisorLevel } from '@ordewell/core';
import type { PlannerBackend } from '@ordewell/ui/protocol';
import {
  AGENT_DEFAULT_MODEL, describeSignInWays, isProviderRunner, runnerEntryReadiness, setsUpKey, signInAction, signInOfVerdict,
  MAX_LOG_CLEANUP_DAYS, MIN_LOG_CLEANUP_DAYS, parallelHint, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, TRIM_AFTER_DAYS,
  SUPERVISOR_LEVEL_LABEL, supervisorPausedLine, TERMINAL_UI_SIGN_IN, type RunnerSignIn,
  describeRefusedPlannerModel, NO_PLANNER_MODEL, plannerCandidates, plannerModelRefusal, plannerModels, typedPlannerModelId,
} from '@ordewell/core/plan-utils';
import type { FrameApi, Unregister } from '../../frame/api';
import { formatChord, isMac, parseChord } from '../../frame/keys';
import { useFrameStore } from '../../frame/store';
import { THEME_CHOICES, type ThemePref } from '../../frame/themePref';
import { daemonHost, type DaemonHost } from '../../session/DaemonHost';
import { plannerRunnerFor } from '@ordewell/ui/host';
import { useSession } from '../../session/useSession';
import { all } from '../Stub';
import { AgentAccounts } from './Accounts';
import NumberField from './NumberField';
import { atRunDefaults, runDefaultsChange } from './runDefaults';
import { ModelAllowlist } from './ModelAllowlist';
import { OpenFilesWith } from './OpenFilesWith';
import { Phones } from './Phones';
import { SessionDeletion } from './SessionDeletion';
import { Subplanners } from './Subplanners';
import { runnerRowsFor, useSettings, type RunnerRow } from './useSettings';
import './settings.css';

/**
 * A runner row's ways in, read as the chat's picker reads them: a readiness
 * blocked on a missing key marks them so, which the verdict alone may not.
 */
function rowSignIn(row: RunnerRow): RunnerSignIn | undefined {
  const readiness = row.auth?.state === 'signed-out' ? runnerEntryReadiness(row) : undefined;
  return (readiness?.kind === 'blocked' ? readiness.signIn : undefined) ?? signInOfVerdict(row.id, row.name, row.auth);
}

function Pills<T extends string | boolean>({ label, options, current, onPick }: {
  label: string;
  options: ReadonlyArray<{ label: string; value: T; hint?: string }>;
  current: T;
  onPick(value: T): void;
}): JSX.Element {
  const hint = options.find((option) => option.value === current)?.hint;
  return (
    <div className="settings-field">
      <span className="settings-label">{label}</span>
      <div className="settings-pills" role="group" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.label}
            type="button"
            className={`settings-pill${option.value === current ? ' active' : ''}`}
            aria-pressed={option.value === current}
            onClick={() => { if (option.value !== current) onPick(option.value); }}
          >
            {option.label}
          </button>
        ))}
      </div>
      {hint && <p className="settings-hint">{hint}</p>}
    </div>
  );
}

function Toggle({ label, checked, hint, disabled, onChange }: { label: string; checked: boolean; hint?: string; disabled?: boolean; onChange(checked: boolean): void }): JSX.Element {
  return (
    <label className="settings-toggle">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
      {hint && <span className="settings-hint">{hint}</span>}
    </label>
  );
}

/** Restore for the Run section: it asks inline first, so a stray click never overwrites six settings. */
function RestoreRunDefaults({ disabled, onRestore }: { disabled: boolean; onRestore(): Promise<void> }): JSX.Element {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return <Button size="sm" disabled={disabled} onClick={() => setAsking(true)}>{uiText('Restore defaults')}</Button>;
  }
  return (
    <div className="settings-confirm" role="group" aria-label={uiText("Restore Run settings")}>
      <span className="settings-confirm-text">{uiText('Restore Run settings to their defaults?')}</span>
      <Button size="sm" variant="primary" onClick={() => { void onRestore().finally(() => setAsking(false)); }}>{uiText('Restore')}</Button>
      <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>{uiText('Cancel')}</Button>
    </div>
  );
}

function Planner({ settings, backends, runner, models, noModel, modelsPending, busy, onPlanner, onModel, onEffort }: {
  settings: SettingsResponse;
  backends: readonly PlannerBackend[];
  /** The agent that plans; undefined for a vendor. */
  runner: string | undefined;
  models: DiscoveredModel[] | undefined;
  /** The planner has no model it can start, so its agent default is none either. */
  noModel: boolean;
  modelsPending: boolean;
  busy: boolean;
  onPlanner(provider: string): void;
  onModel(model: string): void;
  onEffort(effort: string): void;
}): JSX.Element {
  const listed = models ?? [];
  // Only what the planner can start is offered; a saved model it cannot start stays selected and marked.
  const current = plannerModels(listed);
  const refusal = plannerModelRefusal(listed, settings.orchestratorModel, runner);
  const saved = listed.find((candidate) => candidate.modelId === settings.orchestratorModel)
    ?? { modelId: settings.orchestratorModel, modelLabel: settings.orchestratorModel, variants: [] } as DiscoveredModel;
  const modelIds = new Set(current.map((model) => model.modelId));
  const choices = modelIds.has(settings.orchestratorModel) ? current : [
    refusal ? { ...saved, modelLabel: uiText('{value} (cannot plan)', { value: saved.modelLabel || saved.modelId }) } : saved,
    ...current,
  ];
  const model = choices.find((candidate) => candidate.modelId === settings.orchestratorModel);
  const efforts = model?.variants ?? [];
  const plannerId = useId();
  const [typed, setTyped] = useState('');
  // The box is on demand: a planner with a list shows only its select until the user asks to type an id; one with none has nothing else.
  const [typing, setTyping] = useState(false);
  const typedBox = useRef<HTMLInputElement>(null);
  useEffect(() => { if (typing) typedBox.current?.focus(); }, [typing]);
  // An id typed here is the planner's whatever it lists: the user's own pick is never refused, and the provider validates last (ADR-0043).
  const useTyped = (): void => {
    const id = typedPlannerModelId(settings.aiProvider, typed);
    if (!id || busy) return;
    onModel(id);
    setTyped('');
    setTyping(false);
  };
  const modelFieldId = useId();
  const effortId = useId();
  // core's list always names the shipped agents, so an uninstalled one keeps
  // its row and says why instead of vanishing from the picker.
  const offered: PlannerBackend[] = backends.some((backend) => backend.id === settings.aiProvider)
    ? [...backends]
    : [{ id: settings.aiProvider, label: settings.aiProvider, kind: 'vendor', usable: true }, ...backends];
  const active = backends.find((backend) => backend.id === settings.aiProvider);
  // An agent with no model picked plans with its own default, a working
  // choice; a vendor has none, so its blank stays a blank.
  const agentDefault = AGENT_DEFAULT_MODEL[0].toUpperCase() + AGENT_DEFAULT_MODEL.slice(1);
  const unassigned = noModel ? NO_PLANNER_MODEL : active?.kind === 'harness' ? agentDefault : '';
  return (
    <>
      <label className="settings-field" htmlFor={plannerId}>
        <span className="settings-label">{uiText('Planner')}</span>
        <select className="ow-select" id={plannerId} aria-label="Planner" value={settings.aiProvider} disabled={busy} onChange={(event) => onPlanner(event.target.value)}>
          {offered.map((backend) => (
            <option key={backend.id} value={backend.id} disabled={!backend.usable}>
              {backend.label}{backend.usable ? '' : ` — ${backend.reason ?? 'not available'}`}
            </option>
          ))}
        </select>
        <span className="settings-hint">
          {PLANNER_HINT}
          {active && (!active.usable || active.auth?.state === 'signed-out') && active.reason ? ` ${active.reason}` : ''}
        </span>
      </label>
      <label className="settings-field" htmlFor={modelFieldId}>
        <span className="settings-label">{uiText('Planner model')}</span>
        <select className="ow-select" id={modelFieldId} aria-label={uiText("Planner model")} value={settings.orchestratorModel} disabled={busy || modelsPending || choices.length === 0} onChange={(event) => onModel(event.target.value)}>
          {choices.length === 0 && <option value={settings.orchestratorModel}>{settings.orchestratorModel || unassigned || uiText('No model listed')}</option>}
          {choices.map((candidate) => <option key={candidate.modelId} value={candidate.modelId}>{candidate.modelLabel || candidate.modelId || unassigned}</option>)}
        </select>
        {refusal && <span className="settings-hint">{describeRefusedPlannerModel(settings.orchestratorModel, refusal)}</span>}
      </label>
      {current.length > 0 && !typing && (
        <span className="settings-field settings-typed-open">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setTyping(true)}>{uiText('Other model id…')}</Button>
        </span>
      )}
      {(current.length === 0 || typing) && (
      <div className="settings-field settings-typed-model">
        <span className="settings-label">{uiText('Other model id')}</span>
        <span className="settings-typed-row">
          <input
            className="ow-input"
            type="text"
            aria-label={uiText("Planner model id")}
            placeholder={current.length === 0 ? uiText('No model listed: type a model id') : uiText('Type a model id to use it')}
            ref={typedBox}
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); useTyped(); } }}
          />
          <Button size="sm" aria-label={uiText("Use model id")} disabled={busy || typed.trim() === ''} onClick={useTyped}>{uiText('Use')}</Button>
        </span>
      </div>
      )}
      {efforts.length > 0 && (
        <label className="settings-field" htmlFor={effortId}>
          <span className="settings-label">{uiText('Thinking effort')}</span>
          <select className="ow-select" id={effortId} aria-label={uiText("Thinking effort")} value={settings.plannerThinkingEffort} disabled={busy} onChange={(event) => onEffort(event.target.value)}>
            <option value="">{uiText('Default')}</option>
            {efforts.map((variant) => <option key={variant.id} value={variant.id}>{variant.label || variant.id}</option>)}
          </select>
        </label>
      )}
    </>
  );
}

/**
 * Settings (W2's planner, ADR-0030's run settings, the runner catalog and the
 * desktop's own preferences), over the daemon's existing settings routes. No
 * value is held here: every write answers with the settings as they now stand.
 */
function SettingsTab({ host, platform, machine }: { host: DaemonHost; platform: string; /** The machine the window is on, when it is another. */ machine?: string }): JSX.Element {
  const { sessionId, state, readOnly } = useSession(host);
  const frame = useFrameStore();
  // The palette command's own keys, as the activity bar reads them, so the Theme hint names this computer's shortcut.
  const paletteKeys = useSyncExternalStore(frame.subscribe, () => frame.getSnapshot().commands.find((command) => command.id === 'palette.open')?.keys);
  const paletteChord = paletteKeys ? `${formatChord(parseChord(paletteKeys), isMac(platform))}${uiText(', then ')}` : '';
  // A held session's view writes nothing, so it offers no way back either.
  const supervisorStopped = readOnly ? undefined : state.plan?.runSettings?.unsupervised;
  const supervisorPausedUntil = readOnly ? undefined : state.plan?.runSettings?.pausedUntil;
  const {
    view, refresh, rescan, update, updateRun, setRunner, addAccount, renameAccount, removeAccount, savePref, setTheme,
  } = useSettings(host, sessionId);
  const {
    settings, runners, runnersLoading, runnersError, savingRunners, models, modelsLoading, modelsError, prefs, busy, loading, error, backends, accounts, accountsError, accountsBusy,
  } = view;
  // Held here as well as in the prefs so the disclosure answers the click at once, not after the write.
  const [advancedChoice, setAdvancedChoice] = useState<boolean | undefined>(undefined);
  const advancedOpen = advancedChoice ?? prefs?.settingsAdvancedOpen ?? false;
  if (loading && !settings) return <LoadingState label={uiText("Loading settings…")} />;
  if (!settings) {
    return (
      <EmptyState
        icon={CircleAlert}
        title={uiText("Settings could not be loaded")}
        body={error ?? uiText('The daemon did not answer with settings.')}
        action={<Button onClick={() => { void refresh(); }}>{uiText('Retry')}</Button>}
      />
    );
  }

  // The rows wait for the daemon's first word on what is installed: drawn
  // before it, every agent would read as not installed. A re-read keeps them.
  const runnersPending = runnersLoading;
  // The planner's own models alone (ADR-0009): a harness planner's runner's, a
  // vendor its own options, never another configured vendor's, even where a
  // provider runner shares its id and holds a runner's catalog (ADR-0070).
  // Until the runners are known, which one plans is not, so no catalog is offered.
  const plannerRunner = plannerRunnerFor(settings.aiProvider, backends);
  const candidates = runnersPending ? undefined : plannerCandidates(plannerRunner ?? settings.aiProvider, {
    modelsByRunner: models?.modelsByRunner,
    vendorOptions: models?.orchestratorModels,
  });
  const runnerModels: DiscoveredModel[] | undefined = !candidates ? undefined : candidates.kind === 'agent'
    ? candidates.listed
    : candidates.listed.map((option): DiscoveredModel => ({ modelId: option.id, modelLabel: option.label, variants: [] }));
  // Why the planner's runner leaves it no model: its own reason first, as its tasks may still have some.
  const noPlannerModel = plannerRunner !== undefined && candidates?.offered.length === 0
    ? models?.plannerErrors?.[plannerRunner] ?? models?.runnerErrors?.[plannerRunner]
    : undefined;
  const runnerRows = runnerRowsFor(runners, backends);
  const rowsShown = !runnersPending && !(runnersError && runners.length === 0);
  const runnerHint = (row: RunnerRow): string => {
    // Listed only while its key is set, so its key is all there is to say (ADR-0070).
    if (isProviderRunner(row.id) && row.installed) return uiText('The built-in runner, on your {name} key', { name: row.name });
    const parts: string[] = [];
    const state = row.auth?.state;
    const signIn = rowSignIn(row);
    // An agent that only lacks a key was never asked, so it is not signed out (ADR-0060).
    const signedOut = setsUpKey(signIn) ? uiText('API key needed') : uiText('Signed out');
    if (state) parts.push(state === 'signed-in' ? uiText('Signed in') : state === 'signed-out' ? signedOut : uiText('Sign-in unknown'));
    const ways = signIn && state !== 'signed-in' ? describeSignInWays(signIn, TERMINAL_UI_SIGN_IN) : '';
    if (ways) parts.push(ways);
    // An agent the daemon does not list has no reason of its own; the section's hint says what to do.
    if (!row.installed) parts.push(uiText('Not installed'));
    else if (row.reason) parts.push(row.reason);
    return parts.join(' · ');
  };

  return (
    <div className="settings-view">
      <header className="settings-head">
        <h2>{uiText('Settings')}</h2>
        <p>{uiText('The planner, runners and run rules apply to this session and new ones. Keys, accounts, Autonomy, Parallel tasks and runner models apply to every session on this computer.')}</p>
      </header>
      {error && <p className="settings-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><span>{error}</span></p>}
      {busy && <LoadingState className="settings-saving" inline label={modelsLoading ? uiText('Refreshing settings…') : uiText('Saving…')} />}

      <section className="settings-section" aria-labelledby="settings-appearance">
        <h3 id="settings-appearance">{uiText('Appearance')}</h3>
        <label className="settings-field">
          <span className="settings-label">{uiText('Theme')}</span>
          <select className="ow-select" value={prefs?.theme ?? 'dark'} onChange={(event) => { void setTheme(event.target.value as ThemePref); }}>
            {THEME_CHOICES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
          <span className="settings-hint">{uiText('Also in the command palette ({keys}"Theme").', { keys: paletteChord })}</span>
        </label>
      </section>

      <section className="settings-section" aria-labelledby="settings-planner">
        <h3 id="settings-planner">{uiText('Planner')}</h3>
        <Planner
          settings={settings}
          backends={backends}
          runner={plannerRunner}
          models={runnerModels}
          noModel={plannerRunner !== undefined && Boolean(models?.plannerErrors?.[plannerRunner])}
          busy={busy}
          modelsPending={!models && (modelsLoading || modelsError !== undefined)}
          onPlanner={(provider) => { void update({ env: { AI_PROVIDER: provider } }); }}
          // The planner the list was drawn for goes with the pick, so a model is never saved for another planner (ADR-0009).
          onModel={(model) => { void update({ env: { AI_PROVIDER: settings.aiProvider }, orchestratorModel: model }); }}
          onEffort={(effort) => { void update({ plannerThinkingEffort: effort }); }}
        />
        {modelsLoading && <LoadingState inline label={models ? uiText('Refreshing models…') : uiText('Loading models…')} />}
        {!modelsLoading && noPlannerModel && !plannerModelRefusal(runnerModels ?? [], settings.orchestratorModel, plannerRunner) && (
          <p className="settings-hint">{noPlannerModel}</p>
        )}
        {modelsError && <p className="settings-error" role="alert">{uiText('Couldn\'t load models:')} {modelsError}{' '}<Button size="sm" onClick={() => { void rescan(); }}>{uiText('Retry models')}</Button></p>}
      </section>

      <section className="settings-section" aria-labelledby="settings-runners">
        <div className="settings-section-head">
          <h3 id="settings-runners">{uiText('Runners')}</h3>
          <span className="settings-section-actions">
            <Button size="sm" icon={KeyRound} disabled={busy} onClick={() => { void host.enterApiKey(); }}>{uiText('Set API key…')}</Button>
            <Button size="sm" icon={RotateCw} busy={modelsLoading && !loading} disabled={busy} onClick={() => { void rescan(); }}>{uiText('Refresh')}</Button>
          </span>
        </div>
        <p className="settings-hint">
          {RUNNERS_HINT} {uiText('A provider\'s runner needs its API key.')}{rowsShown && runnerRows.some((row) => !row.installed) ? uiText(' Not installed? Install the agent, then Refresh.') : ''}
        </p>
        {runnersError && (
          <p className="settings-error" role="alert">
            <CircleAlert size={16} aria-hidden="true" />
            <span>{uiText('Couldn\'t load coding agents:')} {runnersError}{' '}<Button size="sm" disabled={busy} onClick={() => { void rescan(); }}>{uiText('Retry')}</Button></span>
          </p>
        )}
        {runnersPending && <LoadingState inline label={uiText("Checking coding agents…")} />}
        {accountsError && (
          <p className="settings-error" role="alert">
            <CircleAlert size={16} aria-hidden="true" />
            <span>{uiText('Couldn\'t load accounts:')} {accountsError}{' '}<Button size="sm" disabled={busy} onClick={() => { void rescan(); }}>{uiText('Retry accounts')}</Button></span>
          </p>
        )}
        {rowsShown && <ul className="settings-runners">
          {runnerRows.map((row) => {
            const signIn = rowSignIn(row);
            const state = row.auth?.state;
            const action = state === 'signed-out' ? signInAction(signIn) : null;
            // The same login, offered as the setup that stores a key Ordewell reads.
            const setsUp = setsUpKey(signIn);
            // Only an agent the daemon says takes accounts offers them (ADR-0082 A4).
            const accountAgent = accounts?.agents.find((agent) => agent.runner === row.id);
            return (
              <li key={row.id} className="settings-runner">
                <Toggle
                  label={row.name}
                  checked={row.enabled}
                  disabled={!row.installed || savingRunners.includes(row.id)}
                  hint={runnerHint(row) || undefined}
                  onChange={(enabled) => { void setRunner(row.id, enabled); }}
                />
                {row.installed && ((!models && modelsLoading) || (modelsLoading && models?.pendingRunners?.includes(row.id))) ? <LoadingState inline label={uiText('Loading {name} models…', { name: row.name })} /> : row.installed && !models && modelsError ? null : row.installed ? (
                  <ModelAllowlist
                    runnerId={row.id}
                    runnerName={row.name}
                    models={models?.modelsByRunner[row.id] ?? []}
                    ids={settings.modelAllowlist?.[row.id]}
                    disabled={!row.enabled}
                    error={models?.runnerErrors?.[row.id]}
                    onCommit={(next) => update({ modelAllowlist: { [row.id]: next } })}
                  />
                ) : null}
                {row.installed && (action === 'login' || signIn?.key) && (
                  <span className="settings-runner-actions">
                    {action === 'login' && (
                      <Button size="sm" icon={setsUp ? KeyRound : LogIn} disabled={busy} onClick={() => { void host.handle({ type: 'loginPlanner', runner: row.id }); }}>
                        {setsUp ? uiText('Set up {name}', { name: row.name }) : uiText('Log in')}
                      </Button>
                    )}
                    {signIn?.key && (
                      <Button size="sm" icon={KeyRound} disabled={busy} onClick={() => { void host.enterApiKey(signIn.key?.provider, row.name); }}>
                        {uiText('Set API key…')}
                      </Button>
                    )}
                  </span>
                )}
                {accountAgent && accounts && (
                  <AgentAccounts
                    agent={accountAgent}
                    accounts={accounts.accounts.filter((account) => account.runner === row.id)}
                    runners={runners}
                    busy={busy || accountsBusy}
                    saving={savingRunners}
                    workspace={host.workspace}
                    platform={platform}
                    onAdd={(label, home) => addAccount(row.id, label, home)}
                    onRename={renameAccount}
                    onRemove={removeAccount}
                    onEnable={(id, enabled) => { void setRunner(id, enabled); }}
                    onSignedIn={() => host.accountsChanged()}
                  />
                )}
              </li>
            );
          })}
        </ul>}
      </section>

      <section className="settings-section" aria-labelledby="settings-run">
        <div className="settings-section-head">
          <h3 id="settings-run">{uiText('Run')}</h3>
          <RestoreRunDefaults
            disabled={busy || atRunDefaults(settings)}
            onRestore={() => update(runDefaultsChange())}
          />
        </div>
        <Pills
          label={uiText("Autonomy")}
          options={AUTONOMY.map((option) => ({ ...option }))}
          current={settings.autonomousMode}
          onPick={(autonomousMode) => { void update({ autonomousMode }); }}
        />
        <label className="settings-field">
          <span className="settings-label">{uiText('Supervisor')}</span>
          <select className="ow-select" value={settings.run.supervisorLevel} disabled={busy} onChange={(event) => { void updateRun({ supervisorLevel: event.target.value as SupervisorLevel }); }}>
            {SUPERVISOR_LEVELS.map((level) => <option key={level} value={level}>{SUPERVISOR_LEVEL_LABEL[level]}</option>)}
          </select>
        </label>
        {supervisorStopped !== undefined && (
          // The select cannot send the level it already shows, so the button does.
          <div className="settings-confirm">
            <span className="settings-hint">{uiText('Stopped for this run:')} {supervisorStopped}</span>
            <Button size="sm" disabled={busy} onClick={() => { void updateRun({ supervisorLevel: settings.run.supervisorLevel }); }}>{uiText('Turn back on')}</Button>
          </div>
        )}
        {supervisorStopped === undefined && supervisorPausedUntil !== undefined && (
          // Any level the user sets ends the pause, the one it paused at included.
          <div className="settings-confirm">
            <span className="settings-hint">{supervisorPausedLine(supervisorPausedUntil)}</span>
            <Button size="sm" disabled={busy} onClick={() => { void updateRun({ supervisorLevel: settings.run.supervisorLevel }); }}>{uiText('Resume now')}</Button>
          </div>
        )}
        {settings.run.supervisorLevel !== 'off' && (
          <NumberField
            label={uiText("Supervisor retries")}
            value={settings.run.supervisorRetryLimit}
            min={0}
            busy={busy}
            hint={retriesHint}
            onCommit={(supervisorRetryLimit) => { void updateRun({ supervisorRetryLimit }); }}
          />
        )}
        <Toggle label={MERGE_AT_GATES_LABEL} checked={settings.run.mergeAtGatesAutomatically} onChange={(mergeAtGatesAutomatically) => { void updateRun({ mergeAtGatesAutomatically }); }} />
        <Toggle label={uiText("Autorun")} checked={settings.run.autorun} hint={AUTORUN_HINT} onChange={(autorun) => { void updateRun({ autorun }); }} />
        <NumberField
          label={uiText("Parallel tasks")}
          value={settings.maxParallel}
          min={1}
          busy={busy}
          hint={(n) => parallelHint(n, settings.delegationOffered === true)}
          onCommit={(maxParallel) => { void update({ env: { ORDEWELL_MAX_PARALLEL: String(maxParallel) } }); }}
        />
      </section>

      <Phones host={machine} />

      <section className="settings-section" aria-labelledby="settings-desktop">
        <h3 id="settings-desktop">{uiText('This app')}</h3>
        <OpenFilesWith />
        <Toggle
          label={uiText("Desktop notifications")}
          checked={prefs?.notifications ?? true}
          hint={uiText("When something needs me, or a run ends.")}
          onChange={(notifications) => { void savePref('notifications', notifications); }}
        />
        <Toggle
          label={uiText("Keep running in the tray")}
          checked={prefs?.keepRunningInTray ?? false}
          hint={uiText('The app and its daemon stay open after the last window closes, even with no run live.')}
          onChange={(keepRunningInTray) => { void savePref('keepRunningInTray', keepRunningInTray); }}
        />
        <Toggle
          label={uiText("Reopen projects on launch")}
          checked={prefs?.reopenProjects ?? true}
          onChange={(reopenProjects) => { void savePref('reopenProjects', reopenProjects); }}
        />
        <Toggle
          label={uiText("Check for new versions")}
          // On unless turned off: a prefs file from before the toggle has no key (ADR-0048).
          checked={prefs?.versionCheck ?? true}
          hint={uiText('Once a day, ask ordewell.ai whether a newer version is out, sending this app\'s version and a random install ID.')}
          onChange={(versionCheck) => { void savePref('versionCheck', versionCheck); }}
        />
      </section>

      <section className="settings-section" aria-labelledby="settings-advanced">
        <h3 id="settings-advanced">
          <button
            type="button"
            className="settings-disclosure"
            aria-expanded={advancedOpen}
            aria-controls="settings-advanced-body"
            onClick={() => { setAdvancedChoice(!advancedOpen); void savePref('settingsAdvancedOpen', !advancedOpen); }}
          >
            <Icon icon={advancedOpen ? ChevronDown : ChevronRight} size={16} />
            <span>{uiText('Advanced')}</span>
          </button>
        </h3>
        <div id="settings-advanced-body" className="settings-advanced-body" hidden={!advancedOpen}>
          {/* Absent from a daemon older than the setting: it cleans up after 60 days whatever is chosen here, so an unticked box would be untrue. */}
          {settings.run.logCleanupDays !== undefined && (
            <Toggle
              label={uiText("Clean up logs of unused sessions")}
              checked={settings.run.logCleanupDays > 0}
              hint={uiText('Removes a session\'s raw task logs, script output, research trace and attachments. Its conversation, reports and patches stay. Pinned sessions are never cleaned up.')}
              onChange={(cleanUp) => { void updateRun({ logCleanupDays: cleanUp ? TRIM_AFTER_DAYS : 0 }); }}
            />
          )}
          {settings.run.logCleanupDays > 0 && (
            <NumberField
              label={uiText("Clean up after")}
              value={settings.run.logCleanupDays}
              min={MIN_LOG_CLEANUP_DAYS}
              max={MAX_LOG_CLEANUP_DAYS}
              busy={busy}
              hint={(n) => `Logs are removed after ${n} day${n === 1 ? '' : 's'} without use.`}
              onCommit={(logCleanupDays) => { void updateRun({ logCleanupDays }); }}
            />
          )}
          {/* Absent from a daemon older than the setting, which would delete nothing whatever is chosen here. */}
          {settings.run.sessionDeletionDays !== undefined && <SessionDeletion days={settings.run.sessionDeletionDays} busy={busy} onChange={updateRun} />}
          <Toggle label={uiText("Planned-with line in commits")} checked={settings.run.plannedWithTrailer} onChange={(plannedWithTrailer) => { void updateRun({ plannedWithTrailer }); }} />
          {/* Absent from a daemon older than the setting: it loads them whatever is chosen here, so an unticked box would be untrue. */}
          {settings.run.tasksUseClaudeAiConnectors !== undefined && (
            <Toggle
              label={TASK_CONNECTORS_LABEL}
              checked={settings.run.tasksUseClaudeAiConnectors}
              hint={TASK_CONNECTORS_HINT}
              onChange={(tasksUseClaudeAiConnectors) => { void updateRun({ tasksUseClaudeAiConnectors }); }}
            />
          )}
          {settings.run.supervisorLevel !== 'off' && (
            <NumberField
              label={uiText('Wake-up reads')}
              value={settings.run.wakeUpReadBudget}
              min={1}
              busy={busy}
              hint={(n) => `Up to ${n} read${n === 1 ? '' : 's'} for one supervisor wake-up.`}
              onCommit={(wakeUpReadBudget) => { void updateRun({ wakeUpReadBudget }); }}
            />
          )}
          {/* Settings that are not ready for everyone; the daemon says whether it offers subplanners at all. */}
          {settings.delegationOffered === true && (
            <div className="settings-group">
              <h4>{uiText('Experimental')}</h4>
              <Subplanners run={settings.run} pending={settings.delegationPending === true} busy={busy} onChange={updateRun} />
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function register(api: FrameApi): Unregister {
  const host = daemonHost(api.workspace);
  return all(
    api.registerTabKind({ kind: 'settings', render: () => <SettingsTab host={host} platform={api.platform} machine={api.host} /> }),
    // The key entry is one dialog for every surface: Settings' rows, each
    // signed-out agent's Log in, and this command all reach the host's path.
    api.registerCommand({
      id: 'settings.apiKey',
      title: uiText('Set API key…'),
      run: () => { void host.enterApiKey(); },
    }),
  );
}
