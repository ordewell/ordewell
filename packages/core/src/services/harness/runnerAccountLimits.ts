import type { AccountLimitCollector } from '../AccountLimitMonitor';
import { accountEnv, runnerLabel, type RunnerAccount } from '../RunnerAccounts';
import { CONNECTORS, connectorFor } from './connectors';

/** What a host knows that an account-limit read needs. */
export interface AccountLimitHost {
  isInstalled(runner: string): Promise<boolean>;
  /** The workspace the planner and its tasks run in, asked at each read. */
  workspaceRoot(): string | undefined;
  /** The runner accounts to read beside each agent's default sign-in (ADR-0082); none when absent. */
  accounts?: readonly RunnerAccount[];
}

/**
 * The collectors a host's `AccountLimitMonitor` registers: one for each runner
 * whose connector reads limits, in the order surfaces list them, then each
 * account's own, read under its folder and filed under its runner.
 */
export function runnerAccountLimitCollectors({ isInstalled, workspaceRoot, accounts = [] }: AccountLimitHost): AccountLimitCollector[] {
  return [
    ...Object.entries(CONNECTORS).map(([runner, { accountLimits }]) => accountLimits?.({ workspaceRoot, isInstalled: () => isInstalled(runner) })),
    ...accounts.map(({ runner, runnerId }) => connectorFor(runner)?.accountLimits?.({
      workspaceRoot,
      isInstalled: () => isInstalled(runner),
      account: { runnerId, label: runnerLabel(runnerId), env: accountEnv(runnerId) },
    })),
  ].filter((collector) => collector != null);
}
