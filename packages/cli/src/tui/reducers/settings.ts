import type { GlobalRunSettings, SupervisorLevel } from '@ordewell/core';
import {
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, NOT_A_TREE_BUDGET, SHAPE_LIMITS, SUBPLANNER_ACCOUNTING, SUBPLANNER_APPLIES, SUBPLANNER_CHILD, SUBPLANNER_PENDING_HINT, SUBPLANNER_SCOPE, SUGGESTED_TREE_BUDGET, SUPERVISOR_LEVEL_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, TREE_BUDGET_SUGGESTION, TREE_BUDGET_UNIT,
  autonomyLevelLabel, codexSandboxNotice, keptDelegationBudget, parallelScope, parseCount, parseTreeBudget, rememberDelegationBudget, treeBudgetField, treeBudgetWarning, treeTokens,
} from '@ordewell/core';
import type { ConfirmAction, PickerItem, TuiState } from '../state';
import { countFor, openStepper, reopenStepper, type NumberFormat, type StepChoices, type StepDefinition, type StepperDefinition } from './stepper';
import { step, type Effect, type Step } from './shared';

/**
 * `/settings`: autonomy, supervisor, merging, autorun, parallel tasks, task
 * connectors and subplanners in one stepped panel. Each enter saves its step, and only if it changed, through the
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

/** The tree's shape (ADR-0055 D19): each limit holds while Subplanners is on and is kept while it is off. */
const SHAPE_STEPS = [
  { id: 'depth', label: 'Depth', hint: 'How many levels of child plans may open below your plan', limit: 'depth', field: 'delegationDepth' },
  { id: 'delegatedTasks', label: 'Delegated tasks', hint: 'How many tasks any one plan may hand to subplanners', limit: 'delegatedTasks', field: 'delegatedTasksPerPlan' },
  { id: 'childTasks', label: 'Child plan tasks', hint: 'How many tasks a child plan may hold; your own plan has no such limit', limit: 'tasksPerPlan', field: 'tasksPerChildPlan' },
] as const;

export const SETTINGS: StepperDefinition = {
  title: 'Settings',
  afterSave: 'stay',
  hint: 'Supervisor, automerge and autorun apply to this session; your last change is the default for new ones. Autonomy and Parallel tasks apply to every session.',
  steps: [
    {
      id: 'autonomy',
      label: 'Autonomy',
      items: (state) => [
        { id: 'full', label: 'Full', detail: "New plans run tasks in each runner's autonomous mode", selected: state.autonomous },
        {
          id: 'guarded',
          label: 'Guarded',
          detail: [`New plans run tasks in each runner's safer mode`, codexSandboxNotice(state.modesByRunner)?.line].filter(Boolean).join(' · '),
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
      hint: 'How many times the supervisor may retry one task in a run',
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
      hintFor: (state) => `How many tasks run at once in a run, a live one included. ${parallelScope(state.delegationOffered)}`,
      number: { min: 1, current: (state) => state.maxParallel },
    },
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
    ...SHAPE_STEPS.map(({ id, label, hint, limit, field }): StepDefinition => ({
      id,
      label,
      hint: `${hint}, at most ${SHAPE_LIMITS[limit].hard}.`,
      skip: subplannersOff,
      number: { min: 1, max: SHAPE_LIMITS[limit].hard, current: (state) => state.runSettings[field] },
    })),
  ],
  save: saveChoices,
};

export const openSettings = (state: TuiState): Step => openStepper(state, SETTINGS);

function saveChoices(state: TuiState, choices: StepChoices): Step {
  const run: Partial<GlobalRunSettings> = {};
  const changed: string[] = [];
  const save: Omit<SaveSettingsEffect, 'message'> = { type: 'saveSettings', run, ...(state.sessionId ? { sessionId: state.sessionId } : {}) };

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
  // The shape steps only apply while Subplanners is on; a skipped one leaves its limit as it is.
  for (const { id, label, limit, field } of SHAPE_STEPS) {
    const n = countFor(choices[id], { min: 1, max: SHAPE_LIMITS[limit].hard, current: () => null });
    if (n !== null && n !== state.runSettings[field]) {
      run[field] = n;
      changed.push(`${label} ${n}`);
    }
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
    runSettings: { ...state.runSettings, ...rememberDelegationBudget(effect.run) },
  }, [effect]);
}
