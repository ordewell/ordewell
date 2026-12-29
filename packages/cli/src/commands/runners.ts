import { HEADLESS_CLI_SIGN_IN, SettingsService, autonomyLevelLabel, codexSandboxNotice, describeRunnerSignIn, parseAutonomyLevel } from '@ordewell/core';
import type { ApiClient } from '../apiClient';
import { expandSessionId, flag, flagGiven, positionals, workspaceOf } from '../utils';
import { printSubplannerNote } from '../subplannerNote';
import { connect, fail, fetchCatalog, headlessSignedOut } from './shared';
import { providerListingLine, RERUN_TO_RETRY } from '../vendorListing';

const USAGE = 'Usage: ordewell runners [<runner-id> on|off] [--session-id <id>]';

export async function handleRunners(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const [runner, toggle] = positionals(subArgs);
  const workspace = workspaceOf(subArgs);
  const named = flag(subArgs, '--session-id');
  // A flag given no id would otherwise read as absent, and change the default instead.
  if (flagGiven(subArgs, '--session-id') && (!named || named.startsWith('--'))) fail(USAGE);
  const api = await connect(subArgs, injectedApi);

  const sessionId = named ? expandSessionId(named, workspace) : undefined;
  if (sessionId) {
    // The daemon reads and changes the list of a session it holds, and answers for the default otherwise (ADR-0086).
    try {
      await api.adoptSession(sessionId, workspace);
    } catch (err) {
      fail(`Failed to load session: ${(err as Error).message}`);
    }
  }
  const state = await api.getRunners(undefined, sessionId ? { sessionId } : undefined);

  if (!runner) {
    console.log(sessionId ? `\nRunners in ${sessionId}\n` : '\nRunners\n');
    for (const r of state.runners) {
      // A provider runner shares its name with the API planner (ADR-0070), so the row says it is the built-in runner.
      const kind = r.provider ? '  (built-in runner, on its API key)' : '';
      console.log(`  ${r.enabled ? '✓' : ' '} ${r.id.padEnd(14)} ${r.name}${kind}${r.enabled ? '' : '  (disabled)'}`);
      const way = describeRunnerSignIn(r.auth, HEADLESS_CLI_SIGN_IN);
      if (way) console.log(`      ${way}`);
    }
    // After the runner list, so the daemon has re-probed the host by now. A
    // catalog that cannot be read leaves the list as it is.
    const notice = codexSandboxNotice((await fetchCatalog(api).catch(() => null))?.modesByRunner);
    if (notice) console.log(`\n  ${notice.line}\n  ${notice.docs}`);
    console.log(sessionId
      ? `\n  ✓ = offered to this session's planner. ${USAGE}`
      : `\n  ✓ = what a new session starts with; an open session keeps its own, which --session-id <id> shows and changes.\n  ${USAGE}`);
    return;
  }

  const known = state.runners.find((r) => r.id === runner);
  if (!known) {
    fail(`Unknown runner: ${runner}`, `Enabled or not, this daemon knows: ${state.runners.map((r) => r.id).join(', ')}`);
  }

  const enabled = toggle === undefined ? !known.enabled : toggle === 'on' ? true : toggle === 'off' ? false : null;
  if (enabled === null) fail(USAGE);

  await api.setRunnerEnabled(runner, enabled, sessionId);
  const done = `${runner} ${enabled ? 'enabled' : 'disabled'}`;
  console.log(sessionId
    ? `${done} in ${sessionId}, and for new sessions.`
    : `${done} for new sessions. An open session keeps its own list: add --session-id <id> to change one.`);
  if (enabled) await printSubplannerNote(api, [{ ...known, enabled }]);
}

const AUTO_USAGE = 'Usage: ordewell auto [full|guarded]';

/**
 * The approval posture new plans start in, saved in the user's settings
 * (ADR-0030), where the daemon reads it for each plan. Written here rather than
 * through the daemon, which refuses it as approval posture.
 */
export function handleAuto(subArgs: string[]): void {
  const [arg] = positionals(subArgs);
  const settings = new SettingsService();
  const current = settings.autonomousMode();

  if (!arg) {
    console.log(`Autonomy level: ${autonomyLevelLabel(current)}`);
    console.log(`  ${AUTO_USAGE}`);
    return;
  }

  const enabled = parseAutonomyLevel(arg);
  if (enabled === null) fail(AUTO_USAGE);

  settings.setAutonomousMode(enabled);
  console.log(settings.autonomousModeOverridden()
    ? `${autonomyLevelLabel(enabled)} is saved, but ORDEWELL_AUTONOMOUS_MODE in the environment decides the level until it is unset.`
    : `Autonomy level: ${autonomyLevelLabel(enabled)} for new plans.`);
}

/**
 * Re-check runners and have the daemon ask each for its models again; the
 * provider catalogs are the daemon's cached ones. This prints what came back,
 * so a cold or broken catalog is visible rather than inferred from a later
 * command behaving oddly.
 */
export async function handleRefresh(subArgs: string[], injectedApi?: ApiClient): Promise<void> {
  const api = await connect(subArgs, injectedApi);
  const [runners, catalog] = await Promise.all([api.getRunners(), fetchCatalog(api, { refresh: true })]);

  const enabled = runners.runners.filter((r) => r.enabled).map((r) => r.id);
  // No session is named, so this is the default (ADR-0086).
  console.log(`Runners: ${enabled.length} enabled for new sessions${enabled.length ? ` (${enabled.join(', ')})` : ''} of ${runners.runners.length}.`);
  console.log(`Models: ${catalog.models.length} executor, ${catalog.orchestratorModels.length} planner.`);
  console.log(`Providers with a working key: ${catalog.providers.length ? catalog.providers.join(', ') : 'none'}.`);

  for (const { id } of runners.runners) {
    const reason = catalog.runnerErrors[id];
    if (reason) console.error(`⚠ ${id}: ${headlessSignedOut(reason)}`);
  }
  for (const [id, message] of Object.entries(catalog.providerErrors)) {
    console.error(providerListingLine(id, message, catalog.providerStale[id], RERUN_TO_RETRY));
  }
}
