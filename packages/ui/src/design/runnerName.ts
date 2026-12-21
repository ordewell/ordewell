import { accountRunnerLabel, isProviderRunner, RUNNER_LABELS, splitRunnerId, VENDORS } from '@ordewell/core/plan-utils';

// No React here: the session host (`@ordewell/ui/host`) names runners too, and runs where there is none.

/** The shortest a name may get in a narrow row: shortened, never dropped. */
const SHORT_NAMES: Readonly<Record<string, string>> = { 'claude-code': 'Claude' };

/** The account's own name, from the list's `Claude Code · Work`. */
function accountPart(listed: string): string | undefined {
  const prefix = accountRunnerLabel('', '');
  const at = listed.indexOf(prefix);
  return at < 0 ? undefined : listed.slice(at + prefix.length);
}

/**
 * A runner's name for people: a coding agent's own, the built-in runner on a
 * provider under that provider's (ADR-0070), an account's runner as its agent
 * and account (ADR-0082), the account named as `listed` does and by its id
 * where nothing lists it; one Ordewell does not know keeps its id.
 */
export function runnerName(id: string, options: { short?: boolean; listed?: string } = {}): string {
  // A task that runs no agent, such as a script, has no id to name.
  if (!id) return id;
  const { runner, account } = splitRunnerId(id);
  if (Object.hasOwn(RUNNER_LABELS, runner)) {
    const agent = (options.short ? SHORT_NAMES[runner] : undefined) ?? RUNNER_LABELS[runner];
    if (account === undefined) return agent;
    return accountRunnerLabel(agent, (options.listed && accountPart(options.listed)) || account);
  }
  if (isProviderRunner(id)) return options.short ? VENDORS[id].shortLabel : VENDORS[id].label;
  return id;
}
