import type { GlobalRunSettings } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { hasFlag, positionals } from '../utils';
import {
  perTokenLine, perTokenRunners,
  ACT_RISK, AUTORUN_RISK, DELEGATION_RISK, DEPTH_LIMIT, NO_LIMIT_WORD, SUBPLANNER_SCOPE, SUPERVISOR_LEVEL_LABEL, PLANNED_WITH_LABEL, TASK_CONNECTORS_HINT, TASK_CONNECTORS_LABEL, taskConnectorsSummary, automergeSummary, autorunSummary, delegationDepthSummary, delegationSummary, limitHint, limitLine, limitRefusal, parseCount, parseDelegation, parseSwitch, subplannerLimit, supervisorSummary, trailerSummary, turnSubplannersOn,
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
const DELEGATION_USAGE = 'Usage: ordewell delegation [on|off|no-limit|<tokens>]';
/** A plain number stays a count, since scripts pass one: only the M makes it millions. */
const TOKENS_FORM = '<tokens> is a count of tokens, or millions with an M: 200M, 7.5M.';
const DEPTH_USAGE = `  ordewell delegation depth <n> (1 to ${DEPTH_LIMIT.hard})  The most levels below your plan`;
/** The words that set a limit over a plan's whole life, answered since scripts may still say them (ADR-0055 D19). */
const RETIRED_WORDS = ['tasks', 'child-tasks'];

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

/** What the command prints of the setting: nothing of a limit while there is no subplanner to hold to one. */
function delegationLines(run: GlobalRunSettings): string[] {
  const limit = subplannerLimit(run);
  return run.delegationTokens > 0 ? [limitLine(limit), `  ${limitHint(limit)}`] : [];
}

/** The same for a script: counts of tokens as they are saved, and the command's own word for no limit. */
const delegationJson = (run: GlobalRunSettings): string => JSON.stringify({
  subplanners: run.delegationTokens > 0 ? 'on' : 'off',
  ...(run.delegationTokens > 0 ? { limit: subplannerLimit(run) ?? NO_LIMIT_WORD } : {}),
  depth: run.delegationDepth,
}, null, 2);

export async function handleDelegation(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [word, value] = positionals(subArgs);
  const asJson = hasFlag(subArgs, '--json');
  const retired = word !== undefined && RETIRED_WORDS.includes(word);
  if (retired) {
    (asJson ? console.error : console.log)('This limit no longer exists: a plan may hold as many tasks as its goal needs, and Parallel limits what runs at once.');
    if (!asJson) return;
  }
  // A script asked for a document: it gets the setting as it stands, unchanged.
  const arg = retired ? undefined : word;
  const setsDepth = arg === 'depth';
  const depth = setsDepth ? parseCount(value, 1) : null;
  // A depth past its cap is refused here as the daemon would, before anything is sent.
  if (setsDepth && (depth === null || depth > DEPTH_LIMIT.hard)) fail(`Usage: ordewell delegation depth <n>: a whole number from 1 to ${DEPTH_LIMIT.hard}.`);
  const turnOn = arg === 'on';
  let change = setsDepth || arg === undefined || turnOn ? null : parseDelegation(arg);
  if (arg !== undefined && !setsDepth && !turnOn && change === null) fail(`${DELEGATION_USAGE}. ${TOKENS_FORM}`);
  const refused = change?.delegationTokens ? limitRefusal(change.delegationTokens) : null;
  if (refused) fail(`${refused} ${TOKENS_FORM}`);

  const api = await connect(subArgs, injectedApi);
  const settings = await api.getSettings();
  // Only the daemon's own word offers it (ADR-0055 D21): one older than the field says nothing, and never delegates.
  if (settings.delegationOffered === false) fail('Subplanners are switched off here (ORDEWELL_DELEGATION=0).');
  if (settings.delegationOffered !== true) fail('This daemon does not offer subplanners: update Ordewell and restart it.');
  // Such a server ignores the choice and would answer a save as if it had taken it.
  if (change?.delegationUnlimited && settings.run.delegationUnlimited === undefined) fail('This daemon is older than no limit: update Ordewell and restart it.');
  if (depth !== null) {
    await save(api, { delegationDepth: depth });
    const { run } = await api.getSettings();
    console.log(asJson ? delegationJson(run) : `${delegationDepthSummary(run)}, for new sessions.`);
    return;
  }
  if (turnOn) change = turnSubplannersOn(settings.run);
  if (change === null) {
    if (asJson) {
      console.log(delegationJson(settings.run));
      return;
    }
    const billed = perTokenRunners((await api.getRunners(undefined, { cached: true })).runners);
    console.log([delegationSummary(settings.run), ...delegationLines(settings.run), ...(billed.length > 0 ? [`  ${perTokenLine(billed.map((r) => r.name))}`] : [])].join('\n'));
    // It holds while delegation is on and is kept while it is off (ADR-0055 D19).
    console.log(delegationDepthSummary(settings.run));
    console.log(`  ${DELEGATION_USAGE}`);
    console.log(`  ${TOKENS_FORM}`);
    console.log(DEPTH_USAGE);
    console.log(`  A change applies to new sessions. ${OPEN_SESSIONS_KEEP}`);
    return;
  }
  await save(api, change);
  const { run } = await api.getSettings();
  if (asJson) {
    console.log(delegationJson(run));
    return;
  }
  console.log([`${delegationSummary(run)}, for new sessions. ${OPEN_SESSIONS_KEEP}`, ...delegationLines(run)].join('\n'));
  if (run.delegationTokens > 0) {
    console.log(SUBPLANNER_SCOPE);
    console.log(DELEGATION_RISK);
  }
}

function maybe<T>(n: number | null, wrap: (n: number) => T): T | null {
  return n === null ? null : wrap(n);
}
