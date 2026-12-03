import type { AiProvider, RunnerAccountEntry, RunnersResponse } from '@ordewell/core';
import {
  HARNESS_PLANNER_UNAVAILABLE_REASON, RUNNER_CATALOG, RUNNER_LABELS, builtinPlannerBackends, type PlannerUsability, type RunnerAccountRef,
} from '@ordewell/core/plan-utils';
import type { PlannerBackend } from '@ordewell/ui/protocol';

type RunnerEntry = RunnersResponse['runners'][number];

/** A runner account as a planner list needs it: who it is, and, from the accounts list, its sign-in and why it cannot plan. */
export type PlannerAccount = RunnerAccountRef & Partial<Pick<RunnerAccountEntry, 'auth' | 'reason'>>;

/** The accounts a runner list names, each on its own runner's row (ADR-0082). */
function accountsListed(runners: readonly RunnerEntry[]): PlannerAccount[] {
  return runners.flatMap((runner) => (runner.account ? [runner.account] : []));
}

function usabilityOf(entry: RunnerEntry): PlannerUsability {
  return entry.usable === false
    ? { usable: false, reason: entry.reason ?? HARNESS_PLANNER_UNAVAILABLE_REASON, ...(entry.auth ? { auth: entry.auth } : {}) }
    : { usable: true, ...(entry.auth ? { auth: entry.auth } : {}) };
}

/**
 * The planners a surface offers, from core's one list (ADR-0009): every
 * built-in agent, an uninstalled one included and greyed with its reason, each
 * of its accounts right after it (ADR-0082), then the configured vendors.
 * `runners` is the daemon's installed list, so an absent runner is the one
 * this machine does not have. `accounts` defaults to those the list names;
 * Settings passes the accounts list it holds, so an account it just added is
 * offered before the runners are read again.
 */
export function plannerBackendsFor(
  runners: readonly RunnerEntry[],
  providers: readonly AiProvider[],
  accounts: readonly PlannerAccount[] = accountsListed(runners),
): PlannerBackend[] {
  const installed = new Map(runners.map((runner) => [runner.id, runner]));
  const usability: Record<string, PlannerUsability> = {};
  for (const runner of RUNNER_CATALOG) {
    const entry = installed.get(runner.id);
    // An agent the daemon found but cannot start (too old for its ACP profile,
    // or no directly spawnable file) stays listed with the daemon's reason
    // rather than being offered as a planner that will fail at start.
    usability[runner.id] = entry ? usabilityOf(entry) : { usable: false, reason: HARNESS_PLANNER_UNAVAILABLE_REASON };
  }
  for (const account of accounts) {
    const entry = installed.get(account.runnerId);
    usability[account.runnerId] = entry
      ? usabilityOf(entry)
      : account.reason
        ? { usable: false, reason: account.reason }
        : { usable: true, ...(account.auth ? { auth: account.auth } : {}) };
  }
  // The daemon's readiness rides on each agent's row, read from the same
  // record and discovery answer it judges a pick by (ADR-0052).
  const backends: PlannerBackend[] = builtinPlannerBackends(usability, providers, accounts).map((backend) => {
    const readiness = backend.kind === 'harness' ? installed.get(backend.runner ?? backend.id)?.readiness : undefined;
    return readiness ? { ...backend, readiness } : backend;
  });
  // An agent the daemon says can plan is still offered when core's catalog,
  // which names the shipped agents, does not. A runner that cannot plan is no
  // harness planner: a provider runner above all, whose id is a vendor planner's
  // already listed above, the API planner on that same key (ADR-0009, ADR-0070).
  for (const runner of runners) {
    if (RUNNER_CATALOG.some((catalogEntry) => catalogEntry.id === runner.id)) continue;
    // An account's planner is listed beside its agent's already, or, gone from the accounts list, not at all.
    if (runner.account) continue;
    if (runner.plans !== true || runner.provider !== undefined) continue;
    backends.push({
      id: runner.id,
      label: runner.name || RUNNER_LABELS[runner.id] || runner.id,
      kind: 'harness',
      runner: runner.id,
      usable: runner.usable !== false,
      ...(runner.usable === false ? { reason: runner.reason ?? HARNESS_PLANNER_UNAVAILABLE_REASON } : {}),
      ...(runner.auth ? { auth: runner.auth } : {}),
      ...(runner.readiness ? { readiness: runner.readiness } : {}),
    });
  }
  return backends;
}

/**
 * The runner a planner provider drives, or none for a vendor. The backend list
 * is core's one planner list (ADR-0009), the same `runnerForProvider` mapping
 * VS Code sends, so a workspace manifest's own agent resolves too; it is read
 * here rather than from core's main barrel because that barrel is Node-only.
 */
export function plannerRunnerFor(provider: string, backends: readonly PlannerBackend[]): string | undefined {
  if (!provider) return undefined;
  const backend = backends.find((candidate) => candidate.id === provider);
  return backend?.kind === 'harness' ? backend.runner ?? backend.id : undefined;
}
