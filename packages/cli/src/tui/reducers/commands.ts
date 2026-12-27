import { uiText, DISCONNECT_NOTE } from '@ordewell/core';
import { typedRunnerModelId } from '@ordewell/core/plan-utils';
import {
  DEFAULT_DAEMON_PORT, PROVIDER_PRIORITY, SSH_OSES, remoteControlGuide, remoteGuideText, sshOsOf, TERMINAL_UI_COMMANDS, TERMINAL_UI_SIGN_IN, describeSignInWays, endpointUrlProblem, getProviderMeta, isApiProvider, isPlannerBackend, isProviderRunner, providerRunnerLoginNote,
  providerRunnerNamed, runnerForProvider, type AiProvider,
} from '@ordewell/core';
import { missingAccount } from '../../accountWords';
import { handoffCommand } from '../handoff';
import { FEEDBACK_COMMANDS } from '../firstRunFeedback';
import { plannerSwitchOverrideNotice, taskOnlyRunnerRefusal } from '../../plannerModelSwitch';
import { canonicalCommandName, findCommand, renamedNotice, type ParsedCommand } from '../slash';
import { findTask, plannerInFlight, type PickerItem, type TuiState } from '../state';
import { say } from '../transcript';
import { picker, pickerItemsFor } from './pickers';
import { runnerPickRefusal } from '../runnerChoice';
import { plannerStepper } from './plannerStepper';
import { askStopDelegated } from './children';
import { openInbox } from './inbox';
import { showSubplanners } from './planList';
import { openAccounts } from './accounts';
import { openStepper } from './stepper';
import { confirmMark, startPlan, taskActionEffect } from './planPane';
import { answerCheckpoint, continueTaskStep, openTaskView } from './taskView';
import { addTask, confirmForceStartPastGate, taskCommand } from './taskEdits';
import { stopPlanning } from './turnQueue';
import { leaveSession } from './incoming';
import { openSettings } from './settings';
import { fail, requestQuit, step, withSession, type Action, type Effect, type Step, type TaskAction } from './shared';

export const unknownCommand = (state: TuiState, name: string): Step =>
  fail(state, `Unknown command: /${name}. Type /help to see what's available.`);

export function runCommand(state: TuiState, parsed: ParsedCommand): Step {
  const result = dispatchCommand(state, parsed);
  const renamed = renamedNotice(parsed.name);
  return renamed ? { ...result, state: say(result.state, 'system', renamed) } : result;
}

function dispatchCommand(state: TuiState, parsed: ParsedCommand): Step {
  // An alias runs as the command it spells, resolved once here so every case
  // below — which all read `name` — gets the canonical one and none can diverge.
  const name = canonicalCommandName(parsed.name);
  const { args } = parsed;
  if (!findCommand(parsed.name)) return unknownCommand(state, parsed.name);

  switch (name) {
    case 'help':
      return step({ ...state, overlay: { kind: 'help', scroll: 0 } });
    case 'decisions':
      return args[0] && args[0].toLowerCase() !== 'all'
        ? fail(state, 'Usage: /decisions [all]')
        : step({ ...state, overlay: { kind: 'record', scroll: 0, ...(args[0] ? { all: true } : {}) } });
    case 'quit':
      return requestQuit(state);
    case 'refresh': {
      // An explicit /refresh is the user's retry for every agent a refusal
      // left signed out: a periodic reload keeps the refusal (ADR-0052).
      const recheck = state.runners.filter((r) => r.auth?.state === 'signed-out').map((r) => r.id);
      return step(state, [{ type: 'refresh', announce: true, ...(state.sessionId ? { sessionId: state.sessionId } : {}), ...(recheck.length > 0 ? { recheck } : {}) }]);
    }

    case 'run':
      return withSession(state, (sessionId) => startPlan(state, sessionId));
    case 'resume-run':
      return withSession(state, (sessionId) => step(state, [{ type: 'resumeRun', sessionId }]));
    case 'stop':
      // A planner turn first, as Esc does: a turn sent mid-run is the newer
      // thing the user started, and the run outlives it for a second /stop.
      // Stopping a turn brings the queue behind it back into the editor, the
      // way the Esc route does.
      // A planner paused on its context is planner work the user may stop too.
      return withSession(state, (sessionId) =>
        plannerInFlight(state) || state.plannerPause
          ? stopPlanning(state, sessionId)
          : step(state, [{ type: 'stopExecution', sessionId }]),
      );

    case 'planner':
      return setPlanner(state, args);
    case 'key-set':
      return setKey(state, args);
    case 'allowlist':
      return allowlist(state, args);
    case 'runners':
      return runners(state, args);
    case 'login':
      return login(state, args);
    case 'accounts':
      return args.length > 0
        ? fail(state, 'Usage: /accounts: pick the account, or the row that adds one, from its list.')
        : openAccounts(state);
    case 'settings':
      return openSettings(state);
    case 'mouse':
      return setMouseCapture(state, args[0]);
    case 'update':
      return requestUpdate(state);
    case 'remote':
      return remote(state, args[0]);
    // The first-run feedback notice's actions (ADR-0075), there whenever someone wants them.
    case 'feedback':
    case 'star':
      return step(state, [{ type: 'openLink', url: FEEDBACK_COMMANDS[name] }]);

    case 'sessions':
      return step(
        { ...state, overlay: { kind: 'picker', picker: picker(uiText('Sessions'), [], { kind: 'load-session' }, { filterable: true }) } },
        [{ type: 'loadSessions' }],
      );
    case 'merge':
      return handoffCommand(state, args[0]);
    case 'fork':
      return withIdlePlanner(state, (sessionId) => step(state, [{ type: 'forkConversation', sessionId }]));
    case 'rewind':
      return rewind(state, args[0]);
    case 'resend':
      return args[0] === 'cancel'
        ? withSession(state, (sessionId) => step(state, [{ type: 'cancelPlannerResend', sessionId }]))
        : step(say(state, 'system', uiText('A planner turn that hits the planner\'s usage limit is sent again at the reset: /resend cancel keeps it for your next message instead.')));
    case 'compact':
      // A typo such as `retyr` must not spend a planner turn on a plain compaction.
      if (args.length > 1 || (args.length === 1 && args[0] !== 'retry')) return fail(state, 'Usage: /compact [retry]');
      if (args[0] === 'retry') {
        // The daemon says why it refuses, nothing paused included: not pre-judged here.
        return withIdlePlanner(state, (sessionId) => step({ ...state, planner: 'planning' }, [{ type: 'retryPlannerCompaction', sessionId }]));
      }
      return withIdlePlanner(state, (sessionId) =>
        step({ ...state, planner: 'condensing' }, [{ type: 'compactConversation', sessionId }]),
      );
    case 'new':
      return requestNewSession(state);
    case 'delete': {
      const discardUnmerged = args.includes('--discard-unmerged');
      const [sessionId] = args.filter((a) => a !== '--discard-unmerged');
      if (sessionId) return step(state, [{ type: 'deleteSession', sessionId, ...(discardUnmerged ? { discardUnmerged: true as const } : {}) }]);
      // Giving up unmerged work is typed for one named session, never picked off a list.
      if (discardUnmerged) return fail(state, 'Usage: /delete <session-id> [--discard-unmerged]');
      return step(
        { ...state, overlay: { kind: 'picker', picker: picker(uiText('Delete a session'), [], { kind: 'delete-session' }, { filterable: true }) } },
        [{ type: 'loadSessions' }],
      );
    }

    case 'add-task':
      return addTask(state, args.join(' '));
    case 'continue':
      return taskCommand(state, args[0], (sessionId, taskId) => {
        const text = args.slice(1).join(' ').trim();
        if (!text) return fail(state, 'Usage: /continue <id> <message>');
        // The daemon owns the rule and says why it refuses, so nothing is pre-judged here.
        return continueTaskStep(state, sessionId, taskId, text);
      });
    case 'open':
      return taskCommand(state, args[0], (sessionId, taskId) => openTaskView(state, sessionId, taskId));
    case 'inbox':
      return openInbox(state);
    case 'plans':
      return showSubplanners(state);
    case 'checkpoint':
      return taskCommand(state, args[0], (sessionId, taskId) => {
        const answer = args[1]?.toLowerCase();
        const reason = args.slice(2).join(' ').trim();
        if (answer !== 'approve' && answer !== 'reject') return fail(state, 'Usage: /checkpoint <id> approve|reject [reason]');
        if (answer === 'approve' && reason) return fail(state, 'Approving takes no note: reject with a reason to tell the task something.');
        return answerCheckpoint(state, sessionId, taskId, answer, reason);
      });
    case 'revert':
      return taskCommand(state, args[0], (sessionId, taskId) => step(state, [{ type: 'previewRevert', sessionId, taskId }]));
    case 'complete':
    case 'uncomplete':
    case 'skip':
    case 'retry':
    case 'cancel':
    case 'force-start':
      return taskCommand(state, args[0], (sessionId, taskId) => {
        const task = findTask(state.tasks, taskId);
        if (name === 'force-start' && task?.mergeGate?.length) return confirmForceStartPastGate(state, task);
        // Typed out, a mark is deliberate; an AI or script task's override still asks first (ADR-0029).
        if (task && (name === 'complete' || name === 'uncomplete')) return confirmMark(state, task, name, false);
        const asked = task && name === 'cancel' ? askStopDelegated(state, task) : null;
        return asked ?? step(state, [taskActionEffect(state, sessionId, taskId, name as TaskAction)]);
      });
  }

  return fail(state, `/${name} is not wired up yet.`);
}

/**
 * Fork, rewind and compact edit the conversation, so they wait out a planner turn — the
 * daemon refuses them too, but saying so here costs no round trip. A task run
 * is no obstacle: none of them touches the plan it is executing.
 */
export function withIdlePlanner(state: TuiState, run: (sessionId: string) => Step): Step {
  return withSession(state, (sessionId) =>
    plannerInFlight(state)
      ? fail(state, 'The planner is still answering: wait for its reply, or /stop it first.')
      : run(sessionId),
  );
}

/** `on`/`off` when given explicitly, otherwise the opposite of what is set now. */
function resolveToggle(arg: string | undefined, current: boolean): boolean | null {
  const value = arg?.toLowerCase();
  if (value === 'on') return true;
  if (value === 'off') return false;
  if (value === undefined) return !current;
  return null;
}

// Only asks when there is something to lose; an empty/idle session resets
// silently. Mirrors the VS Code extension's confirm-before-reset.
/**
 * Why `/update` must wait, or null when it need not. Exiting stops the daemon
 * this TUI started, and with it a run or a planner turn, so neither is cut off
 * for an update the user can as well run once it ends.
 */
export function updateRefusal(state: TuiState): string | null {
  if (state.status !== 'idle') return uiText('A run is live: /update once it ends, or /stop it first.');
  if (plannerInFlight(state)) return uiText('The planner is still answering: /update once it replies, or /stop it first.');
  return null;
}

/**
 * `/remote`: who is connected now, where anyone is (ADR-0084 M9), each of
 * whom can be disconnected; otherwise, or for a system named, how to connect.
 */
function remote(state: TuiState, asked: string | undefined): Step {
  if (asked !== undefined || !state.presence[state.sessionId ?? '']) return remoteGuide(state, asked);
  const action = { kind: 'connected' as const };
  return step({ ...state, overlay: { kind: 'picker', picker: picker(uiText('Connected now'), pickerItemsFor(state, action), action, { hint: DISCONNECT_NOTE }) } });
}

/** How to control this session from another machine (ADR-0084 M12), said where it can be copied. */
export function remoteGuide(state: TuiState, asked: string | undefined): Step {
  const os = asked === undefined ? sshOsOf(state.reachedAs.platform) : SSH_OSES.find((name) => name === asked.toLowerCase());
  if (!os) return fail(state, 'Usage: /remote [macos|linux|windows]');
  const { user, hostname, port } = state.reachedAs;
  const guide = remoteControlGuide({
    client: 'tui',
    folder: state.workspace,
    ...(state.remoteHost ? { remote: state.remoteHost } : { os, user, hostname }),
    port,
    sharedPort: DEFAULT_DAEMON_PORT,
  });
  return step(say(state, 'system', remoteGuideText(guide)));
}

function requestUpdate(state: TuiState): Step {
  const refusal = updateRefusal(state);
  return refusal ? fail(state, refusal) : step(state, [{ type: 'planUpdate' }]);
}

/** Asks before the TUI exits for an update, naming the command; a copy nothing updates is only told why. */
export function updatePlanned(state: TuiState, plan: Extract<Action, { type: 'updatePlanned' }>['plan']): Step {
  if (plan.kind === 'none') return step(say(state, plan.status === 0 ? 'system' : 'error', plan.message));
  // The run may have started while the copy was being looked at.
  const refusal = updateRefusal(state);
  if (refusal) return fail(state, refusal);
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: uiText('Update Ordewell?'),
      message: uiText('The TUI will exit and run {shown} in this terminal. Start ordewell again afterwards to use the new version.', { shown: plan.shown }),
      action: { kind: 'update' },
    },
  });
}

function requestNewSession(state: TuiState): Step {
  if (state.openingLast) return fail(state, STILL_OPENING);
  const hasContent = state.tasks.length > 0 || state.conversation.blocks.length > 0 || state.goal !== '' || state.status !== 'idle' || plannerInFlight(state);
  if (!state.sessionId || !hasContent) return newSession(state);
  return step({
    ...state,
    overlay: {
      kind: 'confirm',
      title: uiText('Start a new session?'),
      message: uiText('The current plan will be cleared and any running tasks stopped.'),
      action: { kind: 'new-session' },
    },
  });
}

/** Nothing takes back a load on its way: a session started meanwhile would lose the screen to it. */
export const STILL_OPENING = uiText('The last session is opening: try again once it shows.');

export function newSession(state: TuiState): Step {
  // Without this, the outgoing session's execution stream stays open and its
  // task updates keep landing on whatever id matches in the fresh state below.
  const closeEffects: Effect[] = state.sessionId ? [{ type: 'closeSession', sessionId: state.sessionId }] : [];
  // Prompts belong to the session that raised them; the old planner is gone
  // and its pending requests deny on their own timeout. The welcome it opens
  // onto names the commit runs fork from, which a merge may have moved.
  // With no session to leave, a pick held for the next one stays held.
  const left = leaveSession(state, state.sessionId ? [] : ['pickedPlanner', 'pickedRunners']);
  // The session left is the last one now: its close reads that again once it is done.
  return step(state.sessionId ? { ...left, lastGoal: undefined, lastGoalHeld: undefined } : left, [...closeEffects, { type: 'loadIsolationPreview' }]);
}

function setPlanner(state: TuiState, args: string[]): Step {
  if (args[0]) {
    const id = args[0].toLowerCase();
    if (!isPlannerBackend(id)) {
      const taskOnly = taskOnlyRunnerRefusal(id, state.runners, TERMINAL_UI_COMMANDS.pickPlanner);
      if (taskOnly) return fail(state, taskOnly);
      return fail(state, `Unknown planner: ${id}. Run /planner with no arguments to see the list.`);
    }
    const overrideNotice = plannerSwitchOverrideNotice(id, state.plannerEnvOverride);
    return step(state, [{ type: 'setPlanner', provider: id, ...(overrideNotice ? { overrideNotice } : {}) }]);
  }
  const opened = openStepper(state, plannerStepper);
  // The model step lists the chosen backend's catalog, so fetch it fresh; the
  // runner list re-probes the installed agents, so one installed while the TUI
  // runs is offered without /refresh. The open stepper refills as each lands.
  return { ...opened, effects: [...opened.effects, { type: 'loadModels' }, { type: 'loadRunners' }] };
}

/** The provider whose endpoint, not a key, is what sets it up: a local server takes no key. */
const CUSTOM = 'openai_compatible' satisfies AiProvider;

/**
 * `/key-set <provider> <key>` stores the key, `/key-set <provider>` asks for
 * it and a bare `/key-set` lists every provider. A leading `set` is read past:
 * the deprecated `/key` runs this too, and was spelt `/key set <provider>`.
 * Custom is set up by its endpoint, so it takes `<base-url> [<key>]`.
 */
function setKey(state: TuiState, args: string[]): Step {
  const [named, ...key] = args[0]?.toLowerCase() === 'set' ? args.slice(1) : args;
  const search = named?.toLowerCase();
  if (search === 'brave' || search === 'searxng') return setSearchKey(state, search, key);
  if (named) {
    const provider = named.toLowerCase();
    if (!isApiProvider(provider)) {
      return fail(state, `Unknown provider: ${provider}. Run /key-set with no arguments to see the list.`);
    }
    if (key.length === 0) return step({ ...state, overlay: keyPrompt(provider, state.customEndpoint) });
    if (provider === CUSTOM) {
      const [baseUrl = '', ...customKey] = key;
      if (endpointUrlProblem(baseUrl)) return fail(state, `Usage: /key-set ${CUSTOM} <base-url> [<key>]`);
      return saveCustom(state, customKey.join(' '), baseUrl);
    }
    return step(state, [{ type: 'setApiKey', provider, key: key.join(' ') }]);
  }

  // Marked where a key adds no built-in runner: that provider has no model that takes tools to run tasks on.
  const items: PickerItem[] = PROVIDER_PRIORITY.map((id) => {
    const meta = getProviderMeta(id);
    return {
      id,
      label: isProviderRunner(id) ? meta.label : uiText('{label} (planner only)', { label: meta.label }),
      detail: (id === CUSTOM ? meta.baseUrlEnvVar : undefined) ?? meta.apiKeyEnvVar,
      selected: state.configuredProviders.includes(id),
    };
  });
  return step({ ...state, overlay: { kind: 'picker', picker: picker(uiText('API provider key'), items, { kind: 'set-key' }) } });
}

/**
 * `/key-set brave <key>` and `/key-set searxng <url> [<key>]`: the keyed
 * web-search backends, which only the user sets (ADR-0027). Saving one sends
 * the planners' `web_search` there; a bare `/key-set brave` asks for its key.
 */
function setSearchKey(state: TuiState, backend: 'brave' | 'searxng', args: string[]): Step {
  if (backend === 'brave') {
    if (args.length === 0) {
      return step({ ...state, overlay: { kind: 'prompt', title: uiText('Brave Search API key'), hint: uiText('Stored as ORDEWELL_WEB_SEARCH_KEY in your .env; web searches then go to Brave'), value: '', action: { kind: 'search-key', backend } } });
    }
    return step(state, [{ type: 'setSearchBackend', backend, key: args.join(' ') }]);
  }
  const [url = '', ...key] = args;
  if (endpointUrlProblem(url)) return fail(state, 'Usage: /key-set searxng <url> [<key>]');
  return step(state, [{ type: 'setSearchBackend', backend, url, key: key.join(' ') }]);
}

/**
 * Save Custom's endpoint, and its key or, given none, no key at all. The
 * endpoint is held as the one set from here on, so the next `/key-set` offers
 * it; should the daemon refuse it, it is still what was typed to try again.
 */
export function saveCustom(state: TuiState, key: string, baseUrl: string): Step {
  return step({ ...state, customEndpoint: baseUrl }, [{ type: 'setApiKey', provider: CUSTOM, key, baseUrl }]);
}

/**
 * The first prompt of a provider's key entry: its key, or for Custom the
 * endpoint, starting from `endpoint`, the one it has, with its key asked after.
 */
export function keyPrompt(provider: AiProvider, endpoint = ''): TuiState['overlay'] {
  const meta = getProviderMeta(provider);
  if (provider === CUSTOM && meta.baseUrlEnvVar) {
    return {
      kind: 'prompt',
      title: uiText('{label} endpoint URL', { label: meta.label }),
      hint: uiText('Stored as {baseUrlEnvVar} in your .env; its key, if it takes one, is asked next', { baseUrlEnvVar: meta.baseUrlEnvVar }),
      value: endpoint,
      action: { kind: 'api-base-url', provider, envVar: meta.baseUrlEnvVar },
    };
  }
  return {
    kind: 'prompt',
    title: uiText('{label} API key', { label: meta.label }),
    hint: uiText('Stored as {apiKeyEnvVar} in your .env', { apiKeyEnvVar: meta.apiKeyEnvVar }),
    value: '',
    action: { kind: 'api-key', provider, envVar: meta.apiKeyEnvVar },
  };
}

/** Custom's key, once its endpoint is given: optional, so an empty answer saves the endpoint alone and clears the key. */
export function endpointKeyPrompt(provider: AiProvider, baseUrl: string): TuiState['overlay'] {
  const meta = getProviderMeta(provider);
  return {
    kind: 'prompt',
    title: uiText('{label} API key (optional)', { label: meta.label }),
    hint: uiText('Stored as {apiKeyEnvVar} in your .env; Enter with none clears it, for an endpoint that takes no key', { apiKeyEnvVar: meta.apiKeyEnvVar }),
    value: '',
    action: { kind: 'api-key', provider, envVar: meta.apiKeyEnvVar, baseUrl },
  };
}

function allowlist(state: TuiState, args: string[]): Step {
  const [sub, runner, ...rest] = args;

  if (sub === 'set') {
    if (!runner || rest.length === 0) return fail(state, 'Usage: /allowlist set <runner> <id1,id2,…>');
    if (state.runners.length > 0 && !state.runners.some((r) => r.id === runner)) {
      return fail(state, `Unknown runner "${runner}".`);
    }
    const modelIds = rest.join(' ').split(',').map((s) => typedRunnerModelId(runner, s)).filter(Boolean);
    if (modelIds.length === 0) return fail(state, 'Usage: /allowlist set <runner> <id1,id2,…>');
    // Any id may be allowed, listed or not: the allowlist binds what the planner
    // writes, never what the user picks, and the runner validates last (#483, ADR-0043).
    // A provider runner starts only <provider>:<model>, so a bare id is joined to its runner's.
    return step(state, [{ type: 'setAllowlist', runner, modelIds }]);
  }

  if (sub === 'clear') {
    if (!runner) return fail(state, 'Usage: /allowlist clear <runner>');
    return step(state, [{ type: 'setAllowlist', runner, modelIds: [] }]);
  }

  if (sub === 'show' || sub === undefined) {
    const items: PickerItem[] = state.runners.map((r) => ({
      id: r.id,
      label: r.name,
      detail: describeAllowlist(state.allowlist[r.id]),
    }));
    return step(
      {
        ...state,
        overlay: {
          kind: 'picker',
          picker: picker(uiText('Limit models for which runner?'), items, { kind: 'choose-allowlist-runner' }),
        },
      },
      // The model list the next picker is built from must be the runner's real
      // one; refresh it while the user is still choosing a runner.
      [{ type: 'loadModels' }],
    );
  }

  return fail(state, 'Usage: /allowlist [set <runner> <ids> | clear <runner>]');
}

function describeAllowlist(ids: string[] | undefined): string {
  if (!ids || ids.length === 0) return uiText('no restriction');
  return `${ids.length} model${ids.length === 1 ? '' : 's'} allowed`;
}

function runners(state: TuiState, args: string[]): Step {
  const [runner, arg] = args;

  if (runner) {
    const known = state.runners.find((r) => r.id === runner);
    const enabled = resolveToggle(arg, known?.enabled ?? true);
    if (enabled === null) return fail(state, 'Usage: /runners [<runner-id> on|off]');
    // Switching a blocked agent on is a new pick, refused with its way in (ADR-0052).
    const refusal = enabled && known && !known.enabled ? runnerPickRefusal(known) : null;
    if (refusal) return fail(state, refusal);
    return step(state, [{ type: 'setRunnerEnabled', runner, enabled }]);
  }

  const action = { kind: 'set-runners' as const };
  const items = pickerItemsFor(state, action);
  // Another surface shares the saved choice and may have changed it since this
  // list was loaded, so what the ticks show is asked for again as it opens.
  return step({ ...state, overlay: {
    kind: 'picker',
    picker: picker('Runners', items, action, {
      // The list is the open session's own; with none, what the next one starts with (ADR-0086).
      hint: `Enabled runners are the ones ${state.sessionId ? "this session's" : "a new session's"} planner may assign work to.`,
      multi: true,
      chosen: state.runners.filter((r) => r.enabled).map((r) => r.id),
    }),
  } }, [{ type: 'loadRunners' }]);
}

/**
 * `/login` hands this terminal to the login command the runner's own manifest
 * declares, so signing in needs no second shell. Naming a runner signs that one
 * in without touching the planner: `/login codex` while Claude Code plans is
 * how the other agent gets fixed, not a planner switch.
 *
 * The command is read from the daemon's runner row, never built here: Ordewell
 * only runs a login the manifest declared, and a signed-out verdict without one
 * is only worth saying out loud.
 */
function login(state: TuiState, args: string[]): Step {
  // Joined, not just `args[0]`: a display label is two words ("Claude Code").
  const named = args.join(' ').trim();
  // A provider runner has no login whether or not its key is set, so neither
  // its row nor the runner list is needed to say what its way in is (ADR-0070).
  const provider = named ? providerRunnerNamed(named) : undefined;
  if (provider) return step(say(state, 'system', providerRunnerLoginNote(provider)));
  // An empty list before the daemon answers is not evidence the agent is
  // missing; ask again and say so rather than send the user to install it.
  if (!state.runnersKnown) {
    return step(say(state, 'system', uiText('Still checking which coding agents are installed. Try /login again in a moment.')), [{ type: 'loadRunners' }]);
  }
  const runner = named ? matchRunner(state, named) : runnerForProvider(state.plannerProvider);

  if (!runner) {
    return step(say(state, 'system', named
      ? `No installed coding agent matches "${named}". ${signInHint(state)}`
      : `The active planner is not a coding agent, so there is no agent to sign in. ${signInHint(state)}`));
  }

  const row = state.runners.find((r) => r.id === runner);
  if (!row) {
    // Only the active planner can reach here: a named runner was matched in
    // `state.runners` itself, so it always has a row.
    const missing = missingAccount(runner);
    if (missing) return step(say(state, 'system', uiText('{missing} /accounts lists them.', { missing })));
    const label = getProviderMeta(state.plannerProvider)?.label ?? runner;
    return step(say(state, 'system', uiText('{label} is not installed, so there is nothing to sign in. /runners lists what is.', { label })));
  }

  // A provider runner is signed in by the key that lists it (ADR-0070), so the way to change it is the key.
  if (row.provider) return step(say(state, 'system', providerRunnerLoginNote(row.provider)));

  // The row's command alone would sign in the agent's default folder; an account's
  // login is asked of the daemon, which names its folder too (ADR-0082).
  if (row.account) return step(state, [{ type: 'accountLogin', runner: row.id, label: row.name }]);

  const command = row.auth?.loginCommand;
  if (command && command.length > 0) {
    // Offered even when the probe says signed in: an explicit /login may be a
    // re-authentication, and this is the user's request rather than a guess.
    return step(state, [{ type: 'plannerLogin', command, label: row.name, runner: row.id }]);
  }

  // The agent's own route, or the key it can be handed: the same ways in the
  // signed-out hint names (ADR-0052).
  const ways = row.auth?.signIn ? describeSignInWays(row.auth.signIn, TERMINAL_UI_SIGN_IN) : '';
  if (ways) return step(say(state, 'system', `${row.name} has no login Ordewell can run. ${ways}`));
  if (!row.auth) {
    return step(say(state, 'system', uiText('Ordewell could not tell whether {name} is signed in. If it needs a login, run its own command.', { name: row.name })));
  }
  return step(say(state, 'system', uiText('{name} has no login command Ordewell can run: sign in with its own command.', { name: row.name })));
}

/** A runner named on the command line, by its id or its display label. */
function matchRunner(state: TuiState, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return state.runners.find((r) => r.id.toLowerCase() === wanted || r.name.toLowerCase() === wanted)?.id;
}

/** The installed agents that declared a login, as a sentence the notices end on. */
function signInHint(state: TuiState): string {
  const ids = state.runners.filter((r) => (r.auth?.loginCommand?.length ?? 0) > 0).map((r) => r.id);
  return ids.length > 0
    ? `Agents that can sign in: ${ids.join(', ')}.`
    : uiText('No installed agent has a login Ordewell can run.');
}

/**
 * Capture no longer costs the user their selection — the app does the selecting
 * itself now, and confines it to one pane so a copied line cannot be a splice
 * of chat and plan. What `off` still buys is the *terminal's* own selection,
 * which spans both panes and is the only one that can reach a scrollback the
 * alt screen has already scrolled away. The notice names both, because a
 * command whose only stated effect is one the user cannot see is a mystery.
 */
function setMouseCapture(state: TuiState, arg: string | undefined): Step {
  const enabled = resolveToggle(arg, state.mouseCapture);
  if (enabled === null) return fail(state, 'Usage: /mouse [on|off]');
  const noted = say(
    // A selection made under capture is meaningless once the terminal owns the
    // mouse again, and its highlight would sit on screen with nothing able to
    // move it.
    { ...state, mouseCapture: enabled, selection: null },
    'system',
    enabled
      ? uiText('Mouse capture on: the wheel scrolls, and dragging selects within one pane and copies on release.')
      : uiText('Mouse capture off: the terminal\'s own drag-select is back, across both panes; scroll with pgup/pgdn.'),
  );
  return step(noted, [{ type: 'setMouseCapture', enabled }]);
}

function rewind(state: TuiState, arg: string | undefined): Step {
  return withIdlePlanner(state, (sessionId) => {
    if (arg === undefined) {
      return step(
        { ...state, rewindTargets: null, overlay: { kind: 'picker', picker: picker(uiText('Rewind to before…'), [], { kind: 'rewind' }, { filterable: true, hint: uiText('Rewinding forks the conversation from just before the chosen message; the original is kept and the tasks ride along.') }) } },
        [{ type: 'loadRewindTargets', sessionId }],
      );
    }
    if (!/^\d+$/.test(arg)) return fail(state, 'Usage: /rewind [<message>]: or /rewind alone to pick one.');
    return step(state, [{ type: 'loadRewindTargets', sessionId, pick: Number(arg) }]);
  });
}

const REWIND_OPTIONS = [
  { label: uiText('Restore Conversation'), confirms: true },
  { label: uiText('Never mind'), confirms: false },
];

/** Both ways to name a message — the picker and `/rewind <n>` — end at the same confirmation. */
export function pickRewindTarget(state: TuiState, index: number): Step {
  return withIdlePlanner({ ...state, overlay: null }, () => {
    const target = state.rewindTargets?.find((t) => t.index === index);
    if (!target) return fail({ ...state, overlay: null }, `No message ${index} to rewind to: /rewind alone lists them.`);
    return step({
      ...state,
      overlay: {
        kind: 'confirm',
        title: uiText('Rewind'),
        message: uiText('Confirm you want to restore to the point before you sent this message:'),
        quote: target.content,
        note: uiText('The conversation will be forked.\nThe code will be unchanged.'),
        action: { kind: 'rewind', index },
        choice: { options: REWIND_OPTIONS, index: 0 },
      },
    });
  });
}
