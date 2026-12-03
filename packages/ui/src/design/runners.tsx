import { createContext, useCallback, useContext } from 'react';
import { accountRunnerLabel, baseRunnerOf, isProviderRunner, splitRunnerId, VENDORS } from '@ordewell/core/plan-utils';

/**
 * The runners Ordewell knows by name, and the badge that names one. A runner's
 * colour appears on this badge and nowhere else, and always beside its name
 * (docs/desktop/design.md, Visual language, rule 3; checklist C2).
 */
export const RUNNER_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  'copilot-cli': 'GitHub Copilot CLI',
  'qwen-code': 'Qwen Code',
  'gemini-cli': 'Gemini CLI',
  'cursor-agent': 'Cursor',
  cline: 'Cline',
  pi: 'Pi',
};

/** The shortest a name may get in a narrow row: shortened, never dropped. */
const SHORT_NAMES: Readonly<Record<string, string>> = { 'claude-code': 'Claude' };

/**
 * What the host's runner list calls each runner (`displayName`, by id): the one
 * place a drawing surface learns the name a user gave an account (ADR-0082).
 */
export const RunnerNamesContext = createContext<Readonly<Record<string, string>>>({});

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
  if (Object.hasOwn(RUNNER_NAMES, runner)) {
    const agent = (options.short ? SHORT_NAMES[runner] : undefined) ?? RUNNER_NAMES[runner];
    if (account === undefined) return agent;
    return accountRunnerLabel(agent, (options.listed && accountPart(options.listed)) || account);
  }
  if (isProviderRunner(id)) return options.short ? VENDORS[id].shortLabel : VENDORS[id].label;
  return id;
}

/** {@link runnerName} with the names the surrounding {@link RunnerNamesContext} lists. */
export function useRunnerName(): typeof runnerName {
  const names = useContext(RunnerNamesContext);
  return useCallback((id, options) => runnerName(id, { ...options, listed: options?.listed ?? names[id] }), [names]);
}

export interface RunnerBadgeProps {
  runner: string;
  /** In a narrow row: *Claude* for Claude Code. The full name stays in the tooltip. */
  short?: boolean;
  className?: string;
}

/**
 * The runner's colour as text on its own tint, with its name; an account's
 * runner wears its agent's. A runner with no colour of its own (a provider
 * runner, or one a later release adds) is drawn neutral rather than borrowing
 * another's.
 */
export function RunnerBadge({ runner, short, className }: RunnerBadgeProps): JSX.Element {
  const nameOf = useRunnerName();
  const agent = baseRunnerOf(runner);
  const known = Object.hasOwn(RUNNER_NAMES, agent);
  const classes = ['ow-badge', 'ow-runner-badge', known ? `ow-runner-${agent}` : 'ow-runner-other', className].filter(Boolean).join(' ');
  return (
    <span className={classes} data-runner={runner} title={nameOf(runner)}>
      <span className="ow-badge-label">{nameOf(runner, { short })}</span>
    </span>
  );
}
