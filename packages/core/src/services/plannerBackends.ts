import type { AiProvider, PlannerBackendId } from '../interfaces/IConfig';
import type { RunnerId } from '../models/Task';
import { PROVIDER_PRIORITY, VENDORS } from './apiProviders';
import { plannerKeysOf, RUNNER_CATALOG } from './runnerCatalog';
import type { RunnerAuth } from './runnerAuth';
import { accountRunnerLabel, type RunnerAccountRef } from './runnerAccountIds';

/** One harness planner: the runner that plans, under the manifest's own name. */
export interface HarnessPlanner {
  id: PlannerBackendId;
  label: string;
  runner: RunnerId;
}

/** One runner's planner usability, as `RunnerInstallation.plannerUsability` reports it. */
export interface PlannerUsability {
  usable: boolean;
  reason?: string;
  /** The runner's own login verdict, beside usability: a signed-out agent is still offered. */
  auth?: RunnerAuth;
}

/**
 * One entry of the planner backend list (ADR-0009). `id` is the
 * `PlannerBackendId` either way; `runner` is set only for a harness planner, whose model catalog
 * comes from that runner, and `reason` is the second line a surface renders —
 * the block detail for a harness planner, the API-key variable for a vendor.
 */
export interface PlannerBackendEntry {
  id: PlannerBackendId;
  label: string;
  kind: 'harness' | 'vendor';
  runner?: string;
  usable: boolean;
  reason?: string;
  /** Set for a harness planner whose login status was asked; never a gate on `usable`. */
  auth?: RunnerAuth;
}

/** The detail a usable harness planner is always shown with. */
export const HARNESS_PLANNER_REASON = 'coding agent · no API key needed';

/** Shown for a harness planner no host has reported a status for: it may not be installed. */
/** The same detail once the agent's own status command said it is signed in. */
export const HARNESS_PLANNER_SIGNED_IN_REASON = 'signed in · no API key needed';

/** The same detail for an agent with no status command, or one whose answer was unreadable. */
export const HARNESS_PLANNER_NOT_CHECKED_REASON = 'sign-in not checked · no API key needed';

export const HARNESS_PLANNER_UNAVAILABLE_REASON = 'not available';

function usableReason(state: RunnerAuth['state'] | undefined, runner: string): string {
  const key = plannerKeyNeeded(runner);
  // A planner that plans only on a vendor's key is never "no API key needed", whatever its sign-in says.
  if (key) return `coding agent · needs ${key}`;
  return state === 'signed-in' ? HARNESS_PLANNER_SIGNED_IN_REASON
    : state === 'unknown' ? HARNESS_PLANNER_NOT_CHECKED_REASON
    : HARNESS_PLANNER_REASON;
}

/** "an OpenRouter key" for a runner (or an account of it) that plans only on one; undefined for one that needs none. */
export function plannerKeyNeeded(runner: string): string | undefined {
  const keys = plannerKeysOf(runner);
  if (!keys) return undefined;
  // Too many to name: say the kind they are.
  if (keys.length > 2) return keys.includes('anthropic') ? 'a provider key' : 'an OpenAI-compatible provider key';
  const label = keys.map((key) => VENDORS[key].label).join(' or ');
  return `${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label} key`;
}

/**
 * The planner backends every surface offers, in order: the harness planners
 * first, always listed so a missing CLI is greyed with its reason rather than
 * hidden, then the configured vendors in `PROVIDER_PRIORITY` order. Pure: the
 * caller supplies the harness list and what it knows of each runner (VS Code
 * its `plannerUsability` results, the TUI its installed set) and maps the
 * entries to its own item type, keeping surface-specific affordances — e.g. the
 * CLI's empty-vendor placeholder — to itself.
 */
export function plannerBackendEntriesFor(
  harnessPlanners: readonly HarnessPlanner[],
  usability: Readonly<Record<string, PlannerUsability>>,
  configured: readonly AiProvider[],
): PlannerBackendEntry[] {
  const harness: PlannerBackendEntry[] = harnessPlanners.map(({ id, label, runner }) => {
    const status = usability[runner];
    const signedOut = status?.auth?.state === 'signed-out';
    return {
      id,
      label,
      kind: 'harness' as const,
      runner,
      usable: status?.usable ?? false,
      reason: status
        ? (status.reason ?? (signedOut ? (status.auth?.detail ?? 'not logged in') : usableReason(status.auth?.state, runner)))
        : HARNESS_PLANNER_UNAVAILABLE_REASON,
      ...(status?.auth ? { auth: status.auth } : {}),
    };
  });
  const vendors: PlannerBackendEntry[] = PROVIDER_PRIORITY
    .filter((id) => configured.includes(id))
    .map((id) => ({
      id,
      label: VENDORS[id].label,
      kind: 'vendor' as const,
      usable: true,
      reason: VENDORS[id].apiKeyEnvVar,
    }));
  return [...harness, ...vendors];
}

/**
 * The same list from core's built-in runner catalog alone, for a renderer that
 * cannot load the Node-bound provider registry. Hosts use the registry's own
 * `plannerBackendEntries`, which also sees a plugin runner.
 */
export function builtinPlannerBackends(
  usability: Readonly<Record<string, PlannerUsability>>,
  configured: readonly AiProvider[],
  accounts: readonly RunnerAccountRef[] = [],
): PlannerBackendEntry[] {
  return plannerBackendEntriesFor(
    withAccountPlanners(RUNNER_CATALOG.filter((runner) => !runner.taskOnly).map((runner) => ({ id: runner.id, label: runner.label, runner: runner.id })), accounts),
    usability,
    configured,
  );
}

/**
 * `planners` with each account's planner right after its agent's (ADR-0082):
 * an account of an agent that does not plan is no planner, and is left out.
 */
export function withAccountPlanners(planners: readonly HarnessPlanner[], accounts: readonly RunnerAccountRef[]): HarnessPlanner[] {
  return planners.flatMap((planner) => [
    planner,
    ...accounts
      .filter((account) => account.runner === planner.runner)
      .map((account) => ({ id: account.runnerId, label: accountRunnerLabel(planner.label, account.label), runner: account.runnerId })),
  ]);
}
