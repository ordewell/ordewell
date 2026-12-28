import type { GlobalRunSettings, SupervisorLevel } from '@ordewell/core';
import { OTLP_TARGETS, parseOtlp, serializeOtlp, type OtlpEndpoint } from '@ordewell/core/plan-utils';
import {
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, NOT_A_TREE_BUDGET, DEPTH_LIMIT, SUBPLANNER_ACCOUNTING, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUGGESTED_TREE_BUDGET, SUPERVISOR_LEVEL_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, TREE_BUDGET_SUGGESTION, TREE_BUDGET_UNIT,
  autonomyLevelLabel, codexSandboxNotice, keptDelegationBudget, parallelScope, parseCount, parseTreeBudget, rememberDelegationBudget, treeBudgetField, treeBudgetWarning, treeTokens,
} from '@ordewell/core';
import type { ConfirmAction, PickerItem, TuiState } from '../state';
import { countFor, openStepper, reopenStepper, type NumberFormat, type StepChoices, type StepDefinition, type StepperDefinition } from './stepper';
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

/** `s` for suggested: a digit, a point, a comma and an `m` are what a budget is typed with. */
const OFFER_KEY = 's';
const IN_MILLIONS: NumberFormat = {
  read: parseTreeBudget,
  show: treeBudgetField,
  typing: /^[\d.,]*m?$/i,
  step: 1_000_000,
  unit: TREE_BUDGET_UNIT,
  takes: NOT_A_TREE_BUDGET,
  offer: { key: OFFER_KEY, number: SUGGESTED_TREE_BUDGET },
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
    // Offered where the daemon says so (ADR-0056 M9). The budget is a step of
    // its own, shown only while Subplanners is on, so Off leaves a single row;
    // until the user has entered one its box offers core's suggestion, and
    // turning on asks for it first (ADR-0056 M5, ADR-0055 D19). The tree's
    // shape follows it.
    {
      id: 'subplanners',
      label: 'Subplanners',
      hintFor: (state) => [...(state.delegationPending ? [SUBPLANNER_PENDING_HINT] : []), SUBPLANNER_SCOPE, SUBPLANNER_CHILD, 'Turning it on asks you to confirm.', SUBPLANNER_APPLIES].join(' '),
      skip: (state) => !state.delegationOffered,
      items: (state) => switchItems(
        state.runSettings.delegationTokens > 0,
        'A plan may hand a separable part of its goal to a subplanner',
        'Plans stay flat; the tree budget is kept for next time',
      ),
      onward: (state, choices) => choices.subplanners === 'on' && state.runSettings.delegationTokens === 0,
    },
    {
      id: 'budget',
      label: 'Tree budget',
      hintFor: (state) => {
        // What the box holds as it opened, or as it was last set: a low budget somebody kept is warned of and never raised for them.
        const held = state.runSettings.delegationTokens || keptDelegationBudget(state.runSettings) || SUGGESTED_TREE_BUDGET;
        // The warning and the key first: a small terminal cuts a hint at its end.
        return [`For the whole tree, in ${TREE_BUDGET_UNIT}.`, treeBudgetWarning(held), `Press ${OFFER_KEY} to fill in ${treeTokens(SUGGESTED_TREE_BUDGET)}.`, TREE_BUDGET_SUGGESTION, SUBPLANNER_ACCOUNTING].filter(Boolean).join(' ');
      },
      skip: subplannersOff,
      number: { min: 1, as: IN_MILLIONS, current: (state) => (state.runSettings.delegationTokens > 0 ? state.runSettings.delegationTokens : keptDelegationBudget(state.runSettings) ?? SUGGESTED_TREE_BUDGET) },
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
    // Turning on takes the budget on screen; without a whole number there is nothing to turn on at.
    // A first budget is only offered until the user confirms it at its own step (ADR-0056 M5), so On alone saves nothing yet.
    const stepper = state.overlay?.kind === 'stepper' ? state.overlay.stepper : null;
    const offered = stepper?.definition.steps[stepper.current]?.id === 'subplanners' && state.runSettings.delegationTokens === 0 && keptDelegationBudget(state.runSettings) === null;
    const tokens = choices.subplanners === 'on' ? (offered ? null : parseCount(choices.budget, 1)) : 0;
    if (tokens !== null && tokens !== state.runSettings.delegationTokens) {
      run.delegationTokens = tokens;
      const wasOn = state.runSettings.delegationTokens > 0;
      // Turning on asks, and its confirmation carries the warning; a change to a tree already on asks nothing, so its message does.
      changed.push(tokens === 0 ? 'Subplanners off' : wasOn ? [`Tree budget ${treeTokens(tokens)}`, treeBudgetWarning(tokens)].filter(Boolean).join('. ') : `Subplanners on, ${treeTokens(tokens)}`);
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
  const delegationOn = state.runSettings.delegationTokens === 0 && (run.delegationTokens ?? 0) > 0;
  const tooSmall = delegationOn ? treeBudgetWarning(run.delegationTokens ?? 0) : null;
  const risks = [...(run.supervisorLevel === 'act' ? [ACT_RISK] : []), ...(run.autorun ? [AUTORUN_RISK] : []), ...(delegationOn ? [DELEGATION_RISK] : []), ...(tooSmall ? [tooSmall] : [])];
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
    runSettings: { ...state.runSettings, ...rememberDelegationBudget(effect.run) },
  }, [effect]);
}
