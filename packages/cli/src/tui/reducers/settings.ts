import type { GlobalRunSettings, SupervisorLevel } from '@ordewell/core';
import { OTLP_TARGETS, parseOtlp, serializeOtlp, type OtlpEndpoint } from '@ordewell/core/plan-utils';
import {
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, DEPTH_LIMIT, LIMIT_UNIT, NO_LIMIT, NOT_A_LIMIT, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUPERVISOR_LEVEL_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL,
  autonomyLevelLabel, codexSandboxNotice, limitField, limitHint, limitLine, limitWarning, parallelScope, parseCount, readLimit, rememberDelegationBudget, subplannerLimit, turnSubplannersOn,
} from '@ordewell/core';
import type { ConfirmAction, PickerItem, TuiState } from '../state';
import { countFor, NO_NUMBER, openStepper, reopenStepper, type NumberFormat, type StepChoices, type StepDefinition, type StepperDefinition } from './stepper';
import { step, type Effect, type Step } from './shared';

/**
 * `/settings`: autonomy, supervisor, merging, autorun, parallel tasks, task
 * connectors, trace export and subplanners in one stepped panel. Each enter saves its step, and only if it changed, through the
 * same paths the headless commands save them.
 */

export type SaveSettingsEffect = Extract<Effect, { type: 'saveSettings' }>;
type SaveSettingsAction = Extract<ConfirmAction, { kind: 'save-settings' }>;

const SUPERVISOR_DETAIL: Record<SupervisorLevel, string> = {
  off: 'The planner speaks only when you write',
  watch: 'The planner follows your runs and suggests what to do',
  act: 'The planner also runs, stops and retries tasks, edits the plan and merges, without asking',
};

const onOff = (on: boolean): string => (on ? 'on' : 'off');

const switchItems = (current: boolean, onDetail: string, offDetail: string): PickerItem[] => [
  { id: 'on', label: 'On', detail: onDetail, selected: current },
  { id: 'off', label: 'Off', detail: offDetail, selected: !current },
];

const supervisorOff = (_state: TuiState, choices: StepChoices): boolean => choices.supervisor === 'off';

// The counts are typed rather than picked: core takes any whole number from
// their minimum up, with no ceiling (parseCount, parseMaxParallel).
const subplannersOff = (_state: TuiState, choices: StepChoices): boolean => choices.subplanners !== 'on';

const IN_MILLIONS: NumberFormat = {
  read: (text) => readLimit(text).tokens,
  show: limitField,
  typing: /^[\d.,]*m?$/i,
  step: 1_000_000,
  unit: LIMIT_UNIT,
  takes: (text) => (text === '' || text === NO_LIMIT ? NOT_A_LIMIT : readLimit(text).error ?? NOT_A_LIMIT),
  // Absent from a daemon older than the choice, which would save nothing of it.
  none: { key: 'n', label: NO_LIMIT, offered: (state) => state.runSettings.delegationUnlimited !== undefined },
};

function traceEndpoint(state: TuiState): OtlpEndpoint | undefined {
  const endpoint = parseOtlp(state.otlp ?? '');
  return typeof endpoint === 'string' ? undefined : endpoint;
}

function traceAddress(endpoint: OtlpEndpoint): string {
  return `http://127.0.0.1:${endpoint.port}${endpoint.path}`;
}

function traceEdit(state: TuiState, field: keyof OtlpEndpoint, value: string) {
  const traces = { ...traceEndpoint(state) };
  if (value === '') delete traces[field];
  else if (field === 'port') traces.port = Number(value);
  else traces.path = value;
  return parseOtlp(JSON.stringify({ traces }));
}

function traceField(field: keyof OtlpEndpoint, label: string): StepDefinition {
  return {
    id: field, label,
    skip: (state) => !traceEndpoint(state),
    hintFor: (state) => {
      const endpoint = traceEndpoint(state);
      return endpoint ? `${label} for ${traceAddress(endpoint)} · Clear the field to use the default.` : '';
    },
    text: {
      current: (state) => String(traceEndpoint(state)?.[field] ?? ''),
      error: (state, value) => {
        const result = traceEdit(state, field, value);
        return typeof result === 'string' ? result : undefined;
      },
    },
  };
}

/** The limit in the box as it stands, or the saved one while the text is none: what the line above it says. */
function limitShown(state: TuiState): number | null {
  const typed = state.overlay?.kind === 'stepper' ? state.overlay.stepper.entry?.text : undefined;
  if (typed === NO_LIMIT) return null;
  return (typed === undefined ? null : readLimit(typed).tokens) ?? subplannerLimit(state.runSettings);
}

export const SETTINGS: StepperDefinition = {
  title: 'Settings',
  afterSave: 'stay',
  hint: 'Autonomy and Parallel: every session. Supervisor, automerge and autorun: this session, and the default for new ones.',
  steps: [
    {
      id: 'autonomy',
      label: 'Autonomy',
      items: (state) => [
        { id: 'full', label: 'Full', detail: "New plans use each runner's autonomous mode", selected: state.autonomous },
        {
          id: 'guarded',
          label: 'Guarded',
          detail: [`New plans use each runner's safer mode`, codexSandboxNotice(state.modesByRunner)?.line].filter(Boolean).join(' · '),
          selected: !state.autonomous,
        },
      ],
    },
    {
      id: 'supervisor',
      label: 'Supervisor',
      items: (state) => (['off', 'watch', 'act'] as const).map((level) => ({
        id: level, label: SUPERVISOR_LEVEL_LABEL[level], detail: SUPERVISOR_DETAIL[level], selected: state.runSettings.supervisorLevel === level,
      })),
    },
    {
      id: 'retries',
      label: 'Supervisor retries',
      hint: 'Retries the supervisor may make per task in a run',
      skip: supervisorOff,
      number: { min: 0, current: (state) => state.runSettings.supervisorRetryLimit },
    },
    {
      id: 'automerge',
      label: 'Automerge',
      items: (state) => switchItems(
        state.runSettings.mergeAtGatesAutomatically,
        'Merge into your branch by itself at merge gates and at the end of a run',
        'Wait for you to merge',
      ),
    },
    {
      id: 'autorun',
      label: 'Autorun',
      items: (state) => switchItems(
        state.runSettings.autorun,
        'Start each plan the planner submits, without review',
        'Wait for you to review and start each plan',
      ),
    },
    {
      id: 'parallel',
      label: 'Parallel',
      hintFor: (state) => `Tasks at once in a run, a live one included. ${parallelScope(state.delegationOffered)}`,
      number: { min: 1, current: (state) => state.maxParallel },
    },
    {
      id: 'traces',
      label: 'Send traces to',
      hint: 'Send traces from new runs to a local receiver.',
      skip: (state) => state.otlp === undefined,
      items: (state) => {
        const current = traceEndpoint(state);
        const targets = OTLP_TARGETS.map(({ id, name, traces }) => ({
          id, label: name, detail: traceAddress(traces), selected: state.otlp === id,
        }));
        return [
          { id: '', label: 'Off', selected: !current },
          ...targets,
          ...(current && !targets.some(({ selected }) => selected)
            ? [{ id: 'custom', label: 'Custom', detail: traceAddress(current), selected: true }] : []),
        ];
      },
    },
    traceField('port', 'Port'),
    traceField('path', 'Path'),
    {
      id: 'connectors',
      label: 'Connectors',
      hint: `${TASK_CONNECTORS_LABEL}. ${TASK_CONNECTORS_HINT} It applies to every session, from the next task that starts.`,
      // Absent from a daemon older than the setting, which loads them whatever is chosen here.
      skip: (state) => state.runSettings.tasksUseClaudeAiConnectors === undefined,
      items: (state) => switchItems(
        state.runSettings.tasksUseClaudeAiConnectors,
        "Tasks load your account's connectors",
        "Tasks start without your account's connectors",
      ),
    },
    // Offered where the daemon says so (ADR-0056 M9). The limit is a step of
    // its own, shown only while Subplanners is on, so Off leaves a single row.
    {
      id: 'subplanners',
      label: 'Subplanners',
      hintFor: (state) => [...(state.delegationPending ? [SUBPLANNER_PENDING_HINT] : []), SUBPLANNER_SCOPE, SUBPLANNER_CHILD, 'Turning it on asks you to confirm.', SUBPLANNER_APPLIES].join(' '),
      skip: (state) => !state.delegationOffered,
      items: (state) => switchItems(
        state.runSettings.delegationTokens > 0,
        'A plan may hand a separable part of its goal to a subplanner',
        'Plans stay flat',
      ),
    },
    {
      id: 'limit',
      // Named in full by the line under the header, which a narrow terminal cuts.
      label: 'Limit',
      hintFor: (state) => `${limitLine(limitShown(state))}. ${limitHint(limitShown(state))}`,
      skip: subplannersOff,
      number: { min: 1, as: IN_MILLIONS, current: (state) => subplannerLimit(turnedOn(state.runSettings)) ?? NO_NUMBER },
    },
    {
      id: 'depth',
      label: 'Depth',
      hint: `Levels of child plans below yours, at most ${DEPTH_LIMIT.hard}.`,
      skip: subplannersOff,
      number: { min: 1, max: DEPTH_LIMIT.hard, current: (state) => state.runSettings.delegationDepth },
    },
  ],
  save: saveChoices,
};

/** The settings as they are while Subplanners is on, and as turning it on would have them while it is off. */
const turnedOn = (run: GlobalRunSettings): GlobalRunSettings => (run.delegationTokens > 0 ? run : { ...run, ...rememberDelegationBudget(turnSubplannersOn(run), run) });

export const openSettings = (state: TuiState): Step => openStepper(state, SETTINGS);

function saveChoices(state: TuiState, choices: StepChoices): Step {
  const run: Partial<GlobalRunSettings> = {};
  const changed: string[] = [];
  const save: Omit<SaveSettingsEffect, 'message'> = { type: 'saveSettings', run, ...(state.sessionId ? { sessionId: state.sessionId } : {}) };
  const menu = state.overlay?.kind === 'stepper' ? state.overlay.stepper : undefined;
  const active = menu?.definition.steps[menu.current]?.id;
  if (menu && (active === 'traces' || active === 'port' || active === 'path')) {
    const endpoint = active !== 'traces' ? traceEdit(state, active, choices[active])
      : choices.traces === 'custom' ? traceEndpoint(state) : parseOtlp(choices.traces);
    if (typeof endpoint === 'string') return step(state);
    const otlp = serializeOtlp(endpoint);
    if (otlp === state.otlp) return step(state);
    const result = saveSettings(state, { ...save, otlp, message: `Settings: Traces ${endpoint ? traceAddress(endpoint) : 'Off'}` });
    return step(reopenStepper(result.state, menu), result.effects);
  }

  const autonomous = choices.autonomy === 'full';
  if (autonomous !== state.autonomous) {
    save.autonomous = autonomous;
    changed.push(`Autonomy ${autonomyLevelLabel(autonomous)}`);
  }
  const level = choices.supervisor as SupervisorLevel;
  if (level !== state.runSettings.supervisorLevel) {
    run.supervisorLevel = level;
    changed.push(`Supervisor ${SUPERVISOR_LEVEL_LABEL[level]}`);
  }
  // A skipped step has no choice, which leaves its setting as it is.
  if (choices.retries !== undefined && Number(choices.retries) !== state.runSettings.supervisorRetryLimit) {
    run.supervisorRetryLimit = Number(choices.retries);
    changed.push(`Supervisor retries ${choices.retries}`);
  }
  const automerge = choices.automerge === 'on';
  if (automerge !== state.runSettings.mergeAtGatesAutomatically) {
    run.mergeAtGatesAutomatically = automerge;
    changed.push(`Automerge ${onOff(automerge)}`);
  }
  const autorun = choices.autorun === 'on';
  if (autorun !== state.runSettings.autorun) {
    run.autorun = autorun;
    changed.push(`Autorun ${onOff(autorun)}`);
  }
  const parallel = Number(choices.parallel);
  if (parallel !== state.maxParallel) {
    save.maxParallel = parallel;
    changed.push(`Parallel ${parallel}`);
  }
  if (choices.connectors !== undefined && (choices.connectors === 'on') !== state.runSettings.tasksUseClaudeAiConnectors) {
    run.tasksUseClaudeAiConnectors = choices.connectors === 'on';
    changed.push(`Task connectors ${choices.connectors}`);
  }
  // A step that is not offered has no choice, which leaves its setting as it is.
  if (choices.subplanners !== undefined) {
    const wasOn = state.runSettings.delegationTokens > 0;
    const limit = choices.limit === NO_NUMBER ? null : parseCount(choices.limit, 1) ?? undefined;
    if (choices.subplanners !== 'on') {
      if (wasOn) {
        run.delegationTokens = 0;
        changed.push('Subplanners off');
      }
    } else if (limit !== undefined && (!wasOn || limit !== subplannerLimit(state.runSettings))) {
      if (limit === null) run.delegationUnlimited = true;
      else run.delegationTokens = limit;
      // Turning on asks, and its question says what the limit means; a change asks nothing, so its message says what is worth knowing.
      const note = limit === null ? limitHint(limit) : limitWarning(limit);
      changed.push(...(wasOn ? [] : ['Subplanners on']), wasOn && note ? `${limitLine(limit)}. ${note}` : limitLine(limit));
    }
  }
  // The depth step only applies while Subplanners is on; skipped, it leaves the depth as it is (ADR-0055 D19).
  const depth = countFor(choices.depth, { min: 1, max: DEPTH_LIMIT.hard, current: () => null });
  if (depth !== null && depth !== state.runSettings.delegationDepth) {
    run.delegationDepth = depth;
    changed.push(`Depth ${depth}`);
  }

  if (changed.length === 0) return step(state);
  const effect: SaveSettingsEffect = { ...save, message: `Settings: ${changed.join(' · ')}` };
  const delegationOn = state.runSettings.delegationTokens === 0 && (run.delegationUnlimited === true || (run.delegationTokens ?? 0) > 0);
  const limit = run.delegationUnlimited ? null : run.delegationTokens ?? 0;
  const risks = [...(run.supervisorLevel === 'act' ? [ACT_RISK] : []), ...(run.autorun ? [AUTORUN_RISK] : []), ...(delegationOn ? [limitHint(limit), DELEGATION_RISK] : [])];
  if (risks.length === 0) return saveSettings(state, effect);
  // Turning subplanners on is a save of its own, which an open planner takes with the user's next message (ADR-0055 D21).
  const applies = delegationOn ? 'to this session with your next message' : "to this session's run now";
  // The same warning the headless `ordewell supervisor act` and
  // `ordewell autorun on` ask behind; picking the row in a list is no more
  // considered than typing the command.
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: 'Save this setting?',
      message: effect.message,
      note: `${risks.join('\n')}\nIt applies ${applies}, and is the default for new ones.`,
      action: { kind: 'save-settings', effect, ...(state.overlay?.kind === 'stepper' ? { menu: state.overlay.stepper } : {}) },
    },
  });
}

/** The confirmation's answer, back on the menu it was asked from — with the setting saved only if `confirmed`. */
export function answerSaveSettings(state: TuiState, action: SaveSettingsAction, confirmed: boolean): Step {
  const closed = { ...state, overlay: null };
  const { state: next, effects } = confirmed ? saveSettings(closed, action.effect) : step(closed);
  return step(action.menu ? reopenStepper(next, action.menu) : next, effects);
}

/**
 * Everything is updated here, not when the save lands: the flags the autonomy
 * and parallel saves set because the daemon never answers them back, the run
 * settings so the open menu marks the new value at once. The daemon's answer
 * then replaces the run settings with the same values.
 */
export function saveSettings(state: TuiState, effect: SaveSettingsEffect): Step {
  return step({
    ...state,
    ...(effect.autonomous !== undefined ? { autonomous: effect.autonomous } : {}),
    ...(effect.maxParallel !== undefined ? { maxParallel: effect.maxParallel } : {}),
    ...(effect.otlp !== undefined ? { otlp: effect.otlp } : {}),
    runSettings: { ...state.runSettings, ...rememberDelegationBudget(effect.run, state.runSettings) },
  }, [effect]);
}
