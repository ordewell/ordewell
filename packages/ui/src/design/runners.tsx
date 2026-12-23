import { createContext, useCallback, useContext } from 'react';
import { baseRunnerOf, RUNNER_LABELS } from '@ordewell/core/plan-utils';
import { runnerName } from './runnerName';

export { runnerName };


/**
 * What the host's runner list calls each runner (`displayName`, by id): the one
 * place a drawing surface learns the name a user gave an account (ADR-0082).
 */
export const RunnerNamesContext = createContext<Readonly<Record<string, string>>>({});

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
 * runner wears its agent's. The colour appears here and nowhere else
 * (docs/desktop/design.md, Visual language, rule 3; checklist C2). Every agent
 * of core's catalog has one, in the stylesheets; a runner that is not in it (a
 * provider runner, or one a later release adds) is drawn neutral rather than
 * borrowing another's.
 */
export function RunnerBadge({ runner, short, className }: RunnerBadgeProps): JSX.Element {
  const nameOf = useRunnerName();
  const agent = baseRunnerOf(runner);
  const known = Object.hasOwn(RUNNER_LABELS, agent);
  const classes = ['ow-badge', 'ow-runner-badge', known ? `ow-runner-${agent}` : 'ow-runner-other', className].filter(Boolean).join(' ');
  return (
    <span className={classes} data-runner={runner} title={nameOf(runner)}>
      <span className="ow-badge-label">{nameOf(runner, { short })}</span>
    </span>
  );
}
