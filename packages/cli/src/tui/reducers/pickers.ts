import { agentInstallChoices, bytesWord, controlledFrom, noModelListMessage, pinnedFirst, plannerModelName, unlistedPicks, vendorHasNoModelList } from '@ordewell/core';
import { CLI_PROVIDERS, getProviderMeta, plannerBackendEntries, plannerKeyNeeded, runnerForProvider, type PlannerUsability } from '@ordewell/core';
import { signInWord } from '../../accountWords';
import { sessionStatusWord } from '../../utils/output';
import { dependencyCandidates } from '@ordewell/core/plan-utils';
import { plannerModelsFor, plannerRefusalOf } from '../../plannerModelSwitch';
import { findTask, runnerSignInLine, titledRefFor, visibleItems, type ModelView, type PickerItem, type PickerState, type TuiState } from '../state';
import { effortsForTask, listedBy, modelsForRunner, modelsForTask, modesForTask } from '../taskAssignment';
import { runnerRowChoice, runnersInChoiceOrder } from '../runnerChoice';
import { loadedWhen } from '../../vendorListing';

/** The picker id meaning "the runner's own default", as opposed to a model variant. */
export const DEFAULT_EFFORT = '__runner_default__';

/** A fixed, numbered list unless `extra` says it is `filterable`. */
export function picker(
  title: string,
  items: PickerItem[],
  action: PickerState['action'],
  extra: Partial<PickerState> = {},
): PickerState {
  return { title, items, filter: '', index: 0, multi: false, chosen: [], filterable: false, action, ...extra };
}

/**
 * A picker opened before its data arrived (`/sessions`, a task's model) shows
 * an empty list; refill it in place when the fetch lands so the user does not
 * have to close and reopen it.
 */
export function refillPicker(state: TuiState, kinds: PickerState['action']['kind'][]): TuiState {
  const overlay = state.overlay;
  if (overlay?.kind !== 'picker' || !kinds.includes(overlay.picker.action.kind)) return state;

  const items = pickerItemsFor(state, overlay.picker.action);
  return { ...state, overlay: { kind: 'picker', picker: { ...overlay.picker, items, index: 0 } } };
}

/** The session pickers, whose rows move when a pin does. */
export const SESSION_PICKERS: PickerState['action']['kind'][] = ['load-session', 'delete-session'];

/**
 * A session picker refilled with the list or the pins as they now stand: a
 * pinned or unpinned row moves, here or on another surface, and the highlight
 * moves with the row it was on rather than land on whatever took its place.
 */
export function refillSessionPicker(state: TuiState): TuiState {
  const overlay = state.overlay;
  if (overlay?.kind !== 'picker' || !SESSION_PICKERS.includes(overlay.picker.action.kind)) return state;
  const on = visibleItems(overlay.picker)[overlay.picker.index]?.id;
  const next = { ...overlay.picker, items: pickerItemsFor(state, overlay.picker.action) };
  const index = on === undefined ? 0 : Math.max(0, visibleItems(next).findIndex((item) => item.id === on));
  return { ...state, overlay: { kind: 'picker', picker: { ...next, index } } };
}

/**
 * The runners picker opens on what was loaded earlier; when the daemon's saved
 * choice lands it replaces the rows, and the ticks unless the user has already
 * changed them. The highlight stays where the user put it.
 */
export function reseedRunnerChoice(before: TuiState, after: TuiState): TuiState {
  const overlay = after.overlay;
  if (overlay?.kind !== 'picker' || overlay.picker.action.kind !== 'set-runners') return after;
  const enabledIds = (state: TuiState) => state.runners.filter((r) => r.enabled).map((r) => r.id);
  const shown = enabledIds(before);
  const untouched = overlay.picker.chosen.length === shown.length && shown.every((id) => overlay.picker.chosen.includes(id));
  const picker = { ...overlay.picker, items: pickerItemsFor(after, overlay.picker.action) };
  return { ...after, overlay: { kind: 'picker', picker: untouched ? { ...picker, chosen: enabledIds(after) } : picker } };
}

/** Provider name, the lab that made it where another serves it, and price, so the picker states who serves a model. */
function modelDetail(m: ModelView): string | undefined {
  return [m.provider, m.lab, m.pricing].filter(Boolean).join(' · ') || undefined;
}

/**
 * What an empty model picker for `runner` shows: why the daemon says the
 * runner lists nothing, or, when it said nothing, that discovery may not have
 * landed. A signed-out runner's list stays empty after any refresh, so a
 * refresh is offered only where no reason was given.
 */
function noModelsRow(state: TuiState, runner: string | undefined): PickerItem {
  const reason = runner ? state.runnerErrors[runner] : undefined;
  return reason
    ? { id: '', label: `No ${runner} models discovered`, detail: reason, disabled: true }
    : { id: '', label: `No ${runner ?? 'runner'} models discovered yet`, detail: 'run /refresh', disabled: true };
}

/** Why the model saved for the planner in effect cannot start, where `provider` is that planner and it cannot. */
export function refusedSavedModel(state: TuiState, provider: string): string | undefined {
  return provider === state.plannerProvider ? plannerRefusalOf(state.models, runnerForProvider(provider) ?? undefined, state.orchestratorModel) : undefined;
}

/**
 * The planner-model catalog for `provider` (ADR-0009), with `selectedId`
 * marked: its own models alone. A harness planner runs a coding agent, so the
 * only models it can serve are that agent's own; a vendor is sent the id
 * picked, so it is offered only its own, never another configured vendor's.
 */
export function plannerModelItems(state: TuiState, provider: string, selectedId: string): PickerItem[] {
  const runner = runnerForProvider(provider);
  if (!runner) {
    // The planner's own vendor first. Each cause in core's words, which ask the
    // user to check the key or base URL only where those are the likely cause.
    const failed = Object.entries(state.providerErrors ?? {}).sort(([a], [b]) => Number(b === provider) - Number(a === provider));
    const own = failed.some(([id]) => id === provider);
    const label = getProviderMeta(provider)?.label ?? provider;
    // A list the daemon offers from before the failure is shown as that, since when, with the way to ask again (#310 F5).
    const staleSince = (id: string) => state.providerStale?.[id];
    const ownStale = own ? staleSince(provider) : undefined;
    const causes = `⚠ ${failed.map(([id, why]) => `${getProviderMeta(id)?.label ?? id}: ${staleSince(id) !== undefined ? 'reloading it failed: ' : ''}${why}`).join('; ')}`;
    const unavailable: PickerItem[] = failed.length === 0
      ? []
      : [{
        id: '',
        label: ownStale !== undefined ? `Showing ${label}'s model list from ${loadedWhen(ownStale)}` : own ? `Couldn't load models for ${label}` : 'Some providers are unavailable',
        detail: failed.some(([id]) => staleSince(id) !== undefined) ? `${causes.replace(/[.!?]?$/, '.')} Run /refresh to retry.` : causes,
        disabled: true,
      }];
    const listed = plannerModelsFor(state, provider).map((m) => ({ id: m.id, label: m.label, detail: modelDetail(m), selected: m.id === selectedId }));
    // A provider whose API has no model list says so, and that an id can be typed (#483).
    const none: PickerItem[] = listed.length === 0 && vendorHasNoModelList(provider)
      ? [{ id: '', label: noModelListMessage(getProviderMeta(provider)?.label ?? provider), disabled: true }]
      : [];
    return [...unavailable, ...none, ...listed, ...typedPlannerRows(state, provider, listed.map((m) => m.id), selectedId)];
  }

  const items = plannerModelsFor(state, provider)
    .map((m) => ({
      id: m.id,
      label: m.label,
      detail: [
        m.provider,
        m.variants?.length ? effortCount(m.variants.length) : 'runner default effort',
      ].filter(Boolean).join(' · '),
      selected: m.id === selectedId,
    }));
  // A saved model the planner cannot start is shown as that, never as another
  // row's selection, and is a row of its own to keep: Enter on it writes nothing.
  const saved = refusedSavedModel(state, provider);
  const refused: PickerItem[] = saved ? [{ id: state.orchestratorModel, label: `Saved: ${state.orchestratorModel} cannot plan`, detail: saved, selected: state.orchestratorModel === selectedId }] : [];
  const typed = typedPlannerRows(state, provider, [...items.map((m) => m.id), ...refused.map((m) => m.id)], selectedId);
  if (items.length > 0) return [...refused, ...items, ...typed];
  // A blank picker with no explanation reads as a broken command.
  const why = state.plannerErrors[runner];
  return [...refused, why ? { id: '', label: `No ${runner} model can plan`, detail: why, disabled: true } : noModelsRow(state, runner), ...typed];
}

/**
 * What was saved for `provider`'s planner, or is in effect on it, that its list
 * does not hold: a model typed by hand (#483), a row of its own again so that
 * Enter on the step keeps it. One its planner cannot start is not a row: that
 * is the saved-and-refused row's.
 */
function typedPlannerRows(state: TuiState, provider: string, listed: string[], selectedId: string): PickerItem[] {
  const runner = runnerForProvider(provider) ?? undefined;
  const inEffect = provider === state.plannerProvider ? state.orchestratorModel : undefined;
  return unlistedPicks(listed, [state.plannerModels[provider]?.model, inEffect])
    .filter((id) => !plannerRefusalOf(state.models, runner, id))
    .map((id) => ({ id, label: plannerModelName(provider, id), detail: 'typed by hand', selected: id === selectedId }));
}

/** `provider`'s harness model `modelId`, when that agent lists it; a vendor planner has none. */
export function plannerHarnessModel(state: TuiState, provider: string, modelId: string): ModelView | undefined {
  const runner = runnerForProvider(provider);
  const model = runner ? state.models.find((m) => m.id === modelId && m.runners?.includes(runner)) : undefined;
  return model && listedBy(model, runner ?? undefined);
}

/** The variants of a harness planner's model, plus the agent's own default, with `selectedEffort` marked. */
export function plannerEffortItems(state: TuiState, provider: string, modelId: string, selectedEffort: string): PickerItem[] {
  if (!runnerForProvider(provider)) {
    return [{ id: '', label: 'Thinking effort applies to a coding-agent planner', detail: 'switch with /planner', disabled: true }];
  }
  const model = plannerHarnessModel(state, provider, modelId);
  if (!model) {
    return [{ id: '', label: 'No planner model selected', detail: 'pick one with /planner', disabled: true }];
  }
  const variants = model.variants ?? [];
  if (variants.length === 0) {
    return [{ id: '', label: `${model.label} exposes no effort levels`, detail: "it always runs at the agent's default", disabled: true }];
  }
  return [
    { id: DEFAULT_EFFORT, label: 'Runner default', detail: 'Let the agent choose', selected: !selectedEffort },
    ...variants.map((v) => ({ id: v.id, label: v.label, selected: v.id === selectedEffort })),
  ];
}

/** The last row of `/remote`'s list. A machine's id holds no space, so none is mistaken for it. */
export const CONNECT_STEPS_ROW = 'connect steps';

export function pickerItemsFor(state: TuiState, action: PickerState['action']): PickerItem[] {
  if (action.kind === 'rewind') {
    if (state.rewindTargets === null) return [];
    if (state.rewindTargets.length === 0) {
      return [{ id: '', label: 'Nothing to rewind to yet', detail: 'the only message so far is the goal', disabled: true }];
    }
    return [...state.rewindTargets].reverse().map((t) => ({ id: String(t.index), label: t.preview, detail: `message ${t.index}` }));
  }
  if (action.kind === 'load-session' || action.kind === 'delete-session') {
    const pinned = new Set(state.sessionPins);
    return pinnedFirst(state.sessions, state.sessionPins).map((s) => {
      const controlled = controlledFrom(state.presence[s.id] ?? s.connected ?? []);
      return {
        id: s.id,
        label: s.goal || s.id,
        detail: `${pinned.has(s.id) ? 'pinned · ' : ''}${s.taskCount} ${s.taskCount === 1 ? 'task' : 'tasks'} · ${sessionStatusWord(s)}${s.dataBytes !== undefined ? ` · ${bytesWord(s.dataBytes)}` : ''}${controlled ? ` · ${controlled}` : ''}${action.kind === 'delete-session' ? ` · ${s.id.slice(-8)}` : ''}`,
      };
    });
  }
  if (action.kind === 'connected') {
    return [
      ...(state.presence[state.sessionId ?? ''] ?? []).map((machine) => ({
        id: machine.id,
        label: machine.name,
        detail: `since ${new Date(machine.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · enter disconnects`,
      })),
      { id: CONNECT_STEPS_ROW, label: 'How to connect', detail: 'the steps for another machine' },
    ];
  }
  if (action.kind === 'set-allowlist') {
    return modelsForRunner(state.models, action.runner).map((m) => ({
      id: m.id,
      label: m.label,
      detail: [m.provider, m.pricing].filter(Boolean).join(' · ') || undefined,
    }));
  }
  if (action.kind === 'accounts') return accountItems(state);
  if (action.kind === 'account') {
    const account = state.accounts?.accounts.find((a) => a.runnerId === action.runnerId);
    if (!account) return [];
    return [
      // An agent that is not installed has no login to run; its reason says so.
      // One Ordewell runs no login for says how to sign in by hand instead (ADR-0082).
      account.byHand
        ? { id: 'login', label: 'Sign in by hand', detail: account.byHand, disabled: true }
        : { id: 'login', label: 'Sign in', detail: signInWord(account), ...(account.reason ? { disabled: true } : {}) },
      { id: 'rename', label: 'Rename', detail: `the id stays ${account.runnerId}` },
      { id: 'remove', label: 'Remove', detail: 'keeps its folder' },
    ];
  }
  if (action.kind === 'set-runners') {
    // Each row carries its own way in, so a blocked agent can be fixed from the
    // list that shows it, and the choosable ones come first (ADR-0052). An
    // installed agent Ordewell cannot start says why it is unavailable and
    // cannot be switched on for tasks. One already on stays tickable, so the
    // user can switch it off; switching a blocked one on is refused.
    return runnersInChoiceOrder(state.runners).map((runner) => {
      const unavailable = runner.usable === false;
      const row = runnerRowChoice(runner, runner.enabled);
      const way = runnerSignInLine(runner);
      // A provider runner shares its name with the API planner (ADR-0070), so
      // the row says it is the built-in runner, not a coding agent.
      const detail = unavailable ? runner.reason
        : row.choice.group === 'blocked' ? row.status
          : row.choice.status === 'sign-in-unknown' ? way ?? row.status
            : row.status ?? way ?? (runner.provider ? 'built-in runner, on its API key' : undefined);
      return {
        id: runner.id,
        label: runner.name,
        ...(detail ? { detail } : {}),
        ...(unavailable ? { disabled: true } : { ...(row.item.warn ? { warn: true } : {}), ...(row.item.refusal ? { refusal: row.item.refusal } : {}) }),
      };
    });
  }
  if (action.kind === 'set-task-runner') {
    const task = findTask(state.tasks, action.taskId);
    if (!task) return [];
    // The task's own runner is the user's earlier choice and stays choosable
    // whatever has become of it; moving the task onto a blocked one is refused.
    return runnersInChoiceOrder(state.runners).map((runner) => {
      const current = runner.id === task.assignedRunner;
      const row = runnerRowChoice(runner, current);
      const shown = row.choice.status === 'sign-in-unknown' ? undefined : row.status;
      return {
        id: runner.id,
        label: runner.name,
        detail: runner.usable === false
          ? runner.reason
          : shown ?? (runner.enabled ? undefined : 'not enabled for planning'),
        selected: current,
        ...(runner.usable === false ? { disabled: true } : row.item),
      };
    });
  }
  if (action.kind === 'set-task-deps') {
    return dependencyCandidates(state.tasks, action.taskId).map((candidate) => ({
      id: candidate.id,
      label: titledRefFor(state, candidate),
      detail: candidate.status === 'completed' ? 'already completed' : undefined,
    }));
  }
  if (action.kind === 'set-task-skills') {
    const task = findTask(state.tasks, action.taskId);
    if (!task) return [];
    const known = new Set(state.taskSkills.map((s) => s.name));
    return [
      ...state.taskSkills.map((s) => ({ id: s.name, label: s.name, detail: s.description || undefined })),
      // Attached but not in the catalog (created by an earlier task's worktree): keep it
      // selectable so confirming the picker does not silently detach it.
      ...(task.skills ?? []).filter((name) => !known.has(name)).map((name) => ({ id: name, label: `${name} (not found)`, detail: 'not found in the catalog' })),
    ];
  }
  if (action.kind === 'set-task-mode') {
    const task = findTask(state.tasks, action.taskId);
    if (!task) return [];
    return modesForTask(state.modesByRunner, task).map((mode) => ({
      id: mode.id,
      label: mode.label,
      detail: mode.unavailable ?? mode.description,
      selected: mode.id === task.taskMode,
      ...(mode.unavailable ? { disabled: true } : {}),
    }));
  }
  if (action.kind === 'set-task-model') {
    const task = findTask(state.tasks, action.taskId);
    if (!task) return [];
    const items = modelsForTask(state.models, task).map((model) => ({
      id: model.id,
      label: model.label,
      detail: [
        model.provider,
        model.variants?.length ? effortCount(model.variants.length) : 'runner default effort',
      ].filter(Boolean).join(' · '),
      selected: model.id === task.assignedModel?.modelId,
    }));
    // A blank picker with no explanation reads as a broken command.
    return items.length > 0 ? items : [noModelsRow(state, task.assignedRunner)];
  }
  if (action.kind === 'set-task-effort') {
    const task = findTask(state.tasks, action.taskId);
    if (!task) return [];
    const current = task.assignedModel?.thinkingEffort;
    return [
      { id: DEFAULT_EFFORT, label: 'Runner default', detail: 'Let the executor choose', selected: !current },
      ...effortsForTask(state.models, task).map((variant) => ({
        id: variant.id,
        label: variant.label,
        selected: variant.id === current,
      })),
    ];
  }
  return [];
}

/** The row that adds an account for `runner`; no runner id starts with a `+`. */
export const ADD_ACCOUNT = '+';

/**
 * Per agent that takes accounts (ADR-0082): the ones it has, then the row that
 * adds one. An agent without account support gets neither.
 */
function accountItems(state: TuiState): PickerItem[] {
  if (!state.accounts) return [];
  const { accounts, agents } = state.accounts;
  return agents.flatMap((agent): PickerItem[] => [
    ...accounts.filter((account) => account.runner === agent.runner).map((account) => ({
      id: account.runnerId,
      label: account.name,
      // The listing answers for the default; the runner rows answer for the session on screen (ADR-0086).
      detail: [signInWord(account), ...((state.runners.find((r) => r.id === account.runnerId)?.enabled ?? account.enabled) ? [] : ['off, see /runners']), account.home].join(' · '),
    })),
    { id: `${ADD_ACCOUNT}${agent.runner}`, label: `Add a ${agent.label} account` },
  ]);
}

/** For the machine the daemon is on, which is where an agent has to be. */
const installChoices = (state: TuiState) => agentInstallChoices((state.daemonPlatform ?? state.reachedAs.platform) === 'win32' ? 'windows' : 'posix');

/** The agents to choose from while none can plan, each with the account it needs; one that is here and unusable says why instead. */
export function installItems(state: TuiState): PickerItem[] {
  return installChoices(state).map(({ runner, label, account }) => {
    const here = state.runners.find((row) => row.id === runner);
    return { id: runner, label, detail: here?.usable === false ? here.reason ?? 'not usable' : account };
  });
}

/** How to get the agent chosen from {@link installItems}, as lines to copy from. */
export function installSteps(state: TuiState, runner: string): string {
  const agent = installChoices(state).find((choice) => choice.runner === runner);
  if (!agent) return '';
  return [
    ...(state.remoteHost ? [`Install it on ${state.remoteHost}, where the tasks run.`] : []),
    `${agent.label}: ${[agent.account + '.', agent.note, agent.needs].filter(Boolean).join(' ')}`,
    ...(agent.command ? [`\n    ${agent.command}\n`] : []),
    `${agent.command ? `${agent.next} Then /refresh here.` : 'Its guide says how to install it. Then /refresh here.'}`,
    agent.docs,
  ].join('\n');
}

/** A blocked row never carries the check mark, so the current pick is said in words. */
const blockedDetail = (line: string, current: boolean): string => (current ? `(current) ${line}` : line);

/** A status that offers no recovery is said beside what the agent planner needs: no API key, or the one it plans on. */
const QUIET_STATUSES = new Set(['pending', 'sign-in-unknown', 'agent-default']);

function keyNote(runner: string): string {
  const key = plannerKeyNeeded(runner);
  return key ? `needs ${key}` : 'no API key needed';
}

/** '6 effort levels' or '6 levels + default': what the effort list offers, the agent's own default row included. */
function effortCount(variants: number): string {
  return `${variants} effort level${variants === 1 ? '' : 's'} + default`;
}

/**
 * Everything that can plan, in one list (ADR-0009).
 *
 * Coding agents come first: they need no API key, which makes them the answer
 * for the user who has just installed Ordewell and has no vendor account. An
 * agent whose CLI isn't on PATH is left out rather than listed disabled — the
 * list holds only what the user can pick, and a hint stands in its place when
 * nothing can plan (ADR-0009).
 */
export function plannerItems(state: TuiState): PickerItem[] {
  // The daemon's runner list is the TUI's only preflight: it holds the
  // installed runners, and one it calls unusable (too old, or not directly
  // spawnable) is shown disabled with the reason rather than hidden (ADR-0009).
  const installed = new Map(state.runners.map((runner) => [runner.id, runner]));
  // Each account's planner comes after its agent's, from the same rows (ADR-0082).
  const accounts = state.runners.flatMap((runner) => (runner.account ? [runner.account] : []));
  const usability: Record<string, PlannerUsability> = {};
  for (const runner of [...CLI_PROVIDERS.map((id) => runnerForProvider(id)!), ...accounts.map((account) => account.runnerId)]) {
    const known = installed.get(runner);
    usability[runner] = known
      ? {
        usable: known.usable !== false,
        ...(known.usable === false && known.reason ? { reason: known.reason } : {}),
        ...(known.auth ? { auth: known.auth } : {}),
      }
      : { usable: false, reason: 'CLI not installed or not on PATH' };
  }

  const backends = plannerBackendEntries(usability, state.configuredProviders, accounts);
  const offered = backends.filter((entry) => entry.usable);
  // An absent runner is a missing install, which the empty hint names; one
  // the daemon listed but refused is a fact about this machine, and its own
  // reason is what the picker shows.
  const unusable: PickerItem[] = backends
    .filter((entry) => entry.kind === 'harness' && !entry.usable && installed.has(entry.runner ?? entry.id))
    .map((entry) => ({ id: entry.id, label: entry.label, detail: entry.reason, disabled: true }));
  if (offered.length === 0) {
    return [
      ...unusable,
      { id: '', label: 'No planner available', detail: 'install a coding agent or add a key with /key-set', disabled: true },
    ];
  }
  // A blocked agent stays listed, below every choosable backend, with its
  // status and the command that fixes it; a new pick of it is refused with its
  // way in, while the planner in effect stays choosable (ADR-0052).
  const rows = offered.map((entry) => {
    const current = state.plannerProvider === entry.id;
    const runner = entry.kind === 'harness' ? installed.get(entry.runner ?? entry.id) : undefined;
    const row = runner && runnerRowChoice(runner, current);
    const blocked = row?.choice.group === 'blocked';
    const detail = !row?.status ? entry.reason
      : blocked ? blockedDetail(row.status, current)
        : QUIET_STATUSES.has(row.choice.status) ? `${row.status} · ${keyNote(entry.runner ?? entry.id)}` : row.status;
    const item: PickerItem = { id: entry.id, label: entry.label, detail, selected: current, ...(row?.item ?? {}) };
    return { item, blocked };
  });
  const items = [...rows.filter((r) => !r.blocked), ...rows.filter((r) => r.blocked)].map((r) => r.item);

  return [
    ...items,
    ...unusable,
    ...(offered.some((entry) => entry.kind === 'vendor')
      ? []
      : [{ id: '', label: 'No API providers configured', detail: 'add a key with /key-set', disabled: true }]),
  ];
}
