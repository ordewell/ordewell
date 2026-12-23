import { describe, expect, it } from 'vitest';
import { CONNECTORS } from '../harness/connectors';
import { containerRunner } from '../container/containerRunners';
import { inTurnAgents } from '../PlanPrompts';

/**
 * Every question core asks about a runner is answered by its connector
 * (ADR-0060, R1), so a new runner cannot be left out of a table that lives
 * somewhere else: Grok Build and DeepSeek Harness once shipped as planners
 * told to use agents of their own that their start withholds.
 */
const runners = Object.keys(CONNECTORS);
const planners = runners.filter((runner) => CONNECTORS[runner].plans);

describe.each(runners)('the %s connector answers', (runner) => {
  it('which agents its planner explores with', () => {
    expect(['own', 'ordewell', 'none']).toContain(CONNECTORS[runner].plannerAgents.kind);
  });

  it('whether its planner may be offered its own shell', () => {
    expect(['settled', 'checked', 'unchecked']).toContain(CONNECTORS[runner].nativeShell.kind);
  });

  it('what a container needs to run it, or that it has been proven in none', () => {
    const { container } = CONNECTORS[runner];
    if (container !== null) expect(container.binary).toBeTruthy();
    expect(containerRunner(runner)).toEqual(container === null ? undefined : { id: runner, ...container });
  });

  it('how the limits of the account it is signed in to are read, or that they are not', () => {
    const { accountLimits } = CONNECTORS[runner];
    if (accountLimits === null) return;
    expect(accountLimits({ workspaceRoot: () => undefined, isInstalled: async () => false })?.harness).toBe(runner);
  });
});

it.each(planners)('a %s planner is told of its agents by its connector, never by the words for an unknown harness', (runner) => {
  const unknown = inTurnAgents(true, 'no-such-runner');
  expect(unknown).toBe('your own agents, if you have any');
  for (const research of [true, false]) expect(inTurnAgents(true, runner, true, research)).not.toBe(unknown);
});
