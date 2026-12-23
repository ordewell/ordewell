import type { GlobalRunSettings } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { positionals } from '../utils';
import {
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, SUBPLANNER_ACCOUNTING, SHAPE_LIMITS, SUBPLANNER_SCOPE, SUPERVISOR_LEVEL_LABEL, PLANNED_WITH_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, taskConnectorsSummary, SUGGESTED_TREE_BUDGET, TREE_BUDGET_SUGGESTION, treeBudgetField, automergeSummary, autorunSummary, delegationSummary, keptDelegationBudget, parseCount, parseDelegation, parseSwitch, supervisorSummary, trailerSummary, treeBudgetWarning, treeShapeSummary,
} from '@ordewell/core';
import { connect, fail } from './shared';

/**
 * The run settings (ADR-0030), saved as the default for new sessions. A
 * session already open keeps its own copy; only a change made in that session,
 * in the TUI, moves the run under way.
 */

const SUPERVISOR_USAGE = 'Usage: ordewell supervisor [off|watch|act] · ordewell supervisor retries <n> · ordewell supervisor reads <n>';
const AUTOMERGE_USAGE = 'Usage: ordewell automerge [on|off]';
const TRAILER_USAGE = 'Usage: ordewell trailer [on|off]';
const AUTORUN_USAGE = 'Usage: ordewell autorun [on|off]';
const CONNECTORS_USAGE = 'Usage: ordewell connectors [on|off]';
const DELEGATION_USAGE = 'Usage: ordewell delegation [on|off|<tokens>]';
/** A plain number stays a count, since scripts pass one: only the M makes it millions. */
const TOKENS_FORM = '<tokens> is a count of tokens, or millions with an M: 200M, 7.5M.';
/** The tree's shape limits (ADR-0055 D19) and the word each is set by, with the cap the daemon refuses past. */
const SHAPE_WORDS = {
  depth: { limit: 'depth', field: 'delegationDepth', what: 'levels below your plan' },
  tasks: { limit: 'delegatedTasks', field: 'delegatedTasksPerPlan', what: 'delegated tasks in one plan' },
  'child-tasks': { limit: 'tasksPerPlan', field: 'tasksPerChildPlan', what: 'tasks in a child plan' },
} as const;
const shapeUsage = (): string => Object.entries(SHAPE_WORDS)
  .map(([word, { limit, what }]) => `  ordewell delegation ${word} <n> (1 to ${SHAPE_LIMITS[limit].hard})  The most ${what}`).join('\n');

async function save(api: ApiClient, changes: Partial<GlobalRunSettings>): Promise<void> {
  await api.updateRunSettings(changes);
}

export async function handleSupervisor(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg, value] = positionals(subArgs);
  let changes: Partial<GlobalRunSettings> | null = null;
  if (arg === 'off' || arg === 'watch' || arg === 'act') changes = { supervisorLevel: arg };
  else if (arg === 'retries') changes = maybe(parseCount(value, 0), (n) => ({ supervisorRetryLimit: n }));
  else if (arg === 'reads') changes = maybe(parseCount(value, 1), (n) => ({ wakeUpReadBudget: n }));
  if (arg !== undefined && changes === null) fail(SUPERVISOR_USAGE);

  const api = await connect(subArgs, injectedApi);
  if (!changes) {
    console.log(supervisorSummary((await api.getSettings()).run));
    console.log(`  ${SUPERVISOR_USAGE}`);
    return;
  }
  await save(api, changes);
  if (changes.supervisorLevel) console.log(`Supervisor: ${SUPERVISOR_LEVEL_LABEL[changes.supervisorLevel]}, for new sessions.`);
  if (changes.supervisorLevel === 'act') console.log(ACT_RISK);
  if (changes.supervisorRetryLimit !== undefined) console.log(`Supervisor retry limit: ${changes.supervisorRetryLimit} per task.`);
  if (changes.wakeUpReadBudget !== undefined) console.log(`Wake-up read budget: ${changes.wakeUpReadBudget} reads.`);
}

export async function handleAutomerge(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg] = positionals(subArgs);
  const enabled = arg === undefined ? null : parseSwitch(arg);
  if (arg !== undefined && enabled === null) fail(AUTOMERGE_USAGE);

  const api = await connect(subArgs, injectedApi);
  if (enabled === null) {
    console.log(automergeSummary((await api.getSettings()).run));
    console.log(`  ${AUTOMERGE_USAGE}`);
    return;
  }
  await save(api, { mergeAtGatesAutomatically: enabled });
  console.log(`Merge automatically (gates, end of run): ${enabled ? 'on' : 'off'}, for new sessions.`);
}

export async function handleTrailer(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg] = positionals(subArgs);
  const enabled = arg === undefined ? null : parseSwitch(arg);
  if (arg !== undefined && enabled === null) fail(TRAILER_USAGE);

  const api = await connect(subArgs, injectedApi);
  if (enabled === null) {
    console.log(trailerSummary((await api.getSettings()).run));
    console.log(`  ${TRAILER_USAGE}`);
    return;
  }
  await save(api, { plannedWithTrailer: enabled });
  console.log(`${PLANNED_WITH_LABEL}: ${enabled ? 'on' : 'off'}, from each session's next commit.`);
}

export async function handleConnectors(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg] = positionals(subArgs);
  const enabled = arg === undefined ? null : parseSwitch(arg);
  if (arg !== undefined && enabled === null) fail(CONNECTORS_USAGE);

  const api = await connect(subArgs, injectedApi);
  const { run } = await api.getSettings();
  // Such a server ignores the setting and would answer a save as if it had taken it.
  if (run.tasksUseClaudeAiConnectors === undefined) {
    fail('The server running here is older than this setting, and its tasks load your claude.ai connectors. Stop it with `ordewell stop --server`, then run this again.');
  }
  if (enabled === null) {
    console.log(taskConnectorsSummary(run));
    console.log(`  ${TASK_CONNECTORS_HINT}`);
    console.log(`  ${CONNECTORS_USAGE}`);
    return;
  }
  await save(api, { tasksUseClaudeAiConnectors: enabled });
  console.log(`${TASK_CONNECTORS_LABEL}: ${enabled ? 'on' : 'off'}, from the next task that starts.`);
}

export async function handleAutorun(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg] = positionals(subArgs);
  const enabled = arg === undefined ? null : parseSwitch(arg);
  if (arg !== undefined && enabled === null) fail(AUTORUN_USAGE);

  const api = await connect(subArgs, injectedApi);
  if (enabled === null) {
    console.log(autorunSummary((await api.getSettings()).run));
    console.log(`  ${AUTORUN_USAGE}`);
    return;
  }
  await save(api, { autorun: enabled });
  console.log(`Autorun: ${enabled ? 'on: each plan the planner submits starts at once' : 'off: plans wait for your review'}.`);
  if (enabled) console.log(AUTORUN_RISK);
}

/** The command names no session, so it reaches none that is open (ADR-0030). */
const OPEN_SESSIONS_KEEP = 'Sessions already open keep their own setting: change it in each, with /settings or its Settings.';

export async function handleDelegation(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [arg, value] = positionals(subArgs);
  const shape = arg !== undefined && Object.hasOwn(SHAPE_WORDS, arg) ? SHAPE_WORDS[arg as keyof typeof SHAPE_WORDS] : null;
  const limit = shape && parseCount(value, 1);
  // A shape limit past its cap is refused here as the daemon would, before anything is sent.
  const count = shape && limit !== null && limit !== undefined && limit <= SHAPE_LIMITS[shape.limit].hard ? limit : null;
  if (shape && count === null) fail(`${DELEGATION_USAGE.replace('[on|off|<tokens>]', `${arg} <n>`)}: a whole number from 1 to ${SHAPE_LIMITS[shape.limit].hard}.`);
  const turnOn = arg === 'on';
  let tokens = shape || arg === undefined || turnOn ? null : parseDelegation(arg);
  if (arg !== undefined && !shape && !turnOn && tokens === null) fail(`${DELEGATION_USAGE}. ${TOKENS_FORM}`);

  const api = await connect(subArgs, injectedApi);
  const settings = await api.getSettings();
  // Only the daemon's own word offers it (ADR-0055 D21): one older than the field says nothing, and never delegates.
  if (settings.delegationOffered === false) fail('Subplanners are switched off here (ORDEWELL_DELEGATION=0).');
  if (settings.delegationOffered !== true) fail('This daemon does not offer subplanners: update Ordewell and restart it.');
  if (shape && count !== null) {
    await save(api, { [shape.field]: count });
    console.log(`${treeShapeSummary((await api.getSettings()).run)}, for new sessions.`);
    return;
  }
  if (turnOn) {
    // The budget is the user's to enter once (ADR-0056 M5); `on` only brings back the one they kept.
    tokens = keptDelegationBudget(settings.run);
    if (tokens === null) fail(`No tree budget is kept yet: enter one with \`ordewell delegation <tokens>\`. ${TREE_BUDGET_SUGGESTION}`);
  }
  if (tokens === null) {
    console.log(delegationSummary(settings.run));
    // The limits hold while it is on and are kept while it is off (ADR-0055 D19).
    console.log(treeShapeSummary(settings.run));
    console.log(`  ${DELEGATION_USAGE}`);
    console.log(`  ${TOKENS_FORM} ${TREE_BUDGET_SUGGESTION}`);
    console.log(shapeUsage());
    console.log(`  A change applies to new sessions. ${OPEN_SESSIONS_KEEP}`);
    return;
  }
  await save(api, { delegationTokens: tokens });
  console.log(`${delegationSummary((await api.getSettings()).run)}, for new sessions. ${OPEN_SESSIONS_KEEP}`);
  const tooSmall = treeBudgetWarning(tokens);
  if (tooSmall) console.log(`${tooSmall} The suggested one is \`ordewell delegation ${treeBudgetField(SUGGESTED_TREE_BUDGET)}M\`.`);
  if (tokens > 0) {
    console.log(`${SUBPLANNER_SCOPE} ${SUBPLANNER_ACCOUNTING}`);
    console.log(DELEGATION_RISK);
  }
}

function maybe<T>(n: number | null, wrap: (n: number) => T): T | null {
  return n === null ? null : wrap(n);
}
