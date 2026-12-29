import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RUN_SETTINGS_DEFAULTS } from '@ordewell/core';
import { SLASH_COMMANDS } from '../../tui/slash';
import { initialState, reduce, type Action } from '../../tui/reducer';
import { render } from '../../tui/render';
import { style } from '../../tui/ansi';
import type { TaskView, TuiState } from '../../tui/state';

/**
 * Delegation is offered in every build unless the kill switch
 * `ORDEWELL_DELEGATION=0` is set, and the user's budget turns it on (ADR-0056
 * M9). The CLI's own text does not follow this shell's variable, which says
 * nothing of its daemon's; a terminal that has not heard its daemon say it is
 * offered shows nothing of it.
 */
beforeAll(() => { style.enabled = false; });
afterAll(() => { style.enabled = true; });
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

// Not followed by a hyphen, so a workspace path like .../hide-the-delegation-setting is no match.
const DELEGATION = /delegation(?!-)/i;

const task: TaskView = { id: 't1', order: 1, title: 'Build', type: 'ai', status: 'in_progress', dependencies: [] };
const withBudget = (over: Partial<TuiState> = {}): TuiState => {
  const state = initialState({ sessionId: 's1', rows: 40, cols: 120, focus: 'plan', tasks: [task], runSettingsKnown: true, ...over });
  const action: Action = { type: 'settingsLoaded', settings: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 5_000_000 } } };
  return reduce(state, action).state;
};

async function helpWith(env: string | undefined): Promise<{ commands: string[]; help: string; checkpoint: string }> {
  vi.resetModules();
  if (env === undefined) vi.stubEnv('ORDEWELL_DELEGATION', ''); else vi.stubEnv('ORDEWELL_DELEGATION', env);
  const { COMMANDS } = await import('../registry');
  const { printCommandHelp, printHelp } = await import('../../help');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  printHelp();
  const help = log.mock.calls.flat().join('\n');
  log.mockClear();
  printCommandHelp('checkpoint');
  const checkpoint = log.mock.calls.flat().join('\n');
  log.mockRestore();
  return { commands: Object.keys(COMMANDS), help, checkpoint };
}

describe('delegation in the CLI', () => {
  it('is an `ordewell` command in --help, with no variable set', async () => {
    const { commands, help, checkpoint } = await helpWith(undefined);
    expect(commands).toContain('delegation');
    expect(help).toContain('ordewell delegation [on|off|no-limit|<tokens>]');
    for (const option of ['--raise <tokens>', '--answer <words>']) expect(checkpoint).toContain(option);
  });

  it('is in --help under this shell\'s kill switch too: only its daemon says whether it is offered', async () => {
    const { commands, help, checkpoint } = await helpWith('0');
    expect(commands).toContain('delegation');
    expect(help).toContain('ordewell delegation [on|off|no-limit|<tokens>]');
    for (const option of ['--raise <tokens>', '--answer <words>']) expect(checkpoint).toContain(option);
  });

  it('names its flags in the usage of merge, handoff and checkpoint whatever this shell\'s kill switch says', async () => {
    for (const env of [undefined, '0']) {
      vi.resetModules();
      if (env === undefined) vi.stubEnv('ORDEWELL_DELEGATION', ''); else vi.stubEnv('ORDEWELL_DELEGATION', env);
      const { MERGE_USAGE, HANDOFF_USAGE } = await import('../merge');
      expect(MERGE_USAGE).toContain('[--past-checks]');
      expect(HANDOFF_USAGE).toContain('[--past-checks]');
      const { handleCheckpoint } = await import('../task-control');
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
      await expect(handleCheckpoint(['3', 'maybe'])).rejects.toThrow('exit');
      expect(err.mock.calls.flat().join('\n')).toContain('[--raise <tokens>] [--answer <words>]');
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('is named by /settings in the help of the TUI', () => {
    expect(SLASH_COMMANDS.find((c) => c.name === 'settings')?.description).toMatch(/subplanners/i);
  });
});

describe('delegation in the TUI, until its daemon says it is offered', () => {
  it('has no Subplanners step in the /settings panel', () => {
    const typed = { ...initialState({ sessionId: 's1', rows: 40, cols: 120, autonomous: true }), focus: 'chat' as const };
    const opened = reduce({ ...typed, editor: { ...typed.editor, text: '/settings', cursor: 9 } }, { type: 'key', key: { name: 'enter' } }).state;
    const stepper = (opened.overlay as { stepper: { definition: { hint: string }; trail: Array<{ label: string }> } }).stepper;
    expect(stepper.trail.map((t) => t.label)).not.toContain('Subplanners');
    expect(stepper.definition.hint).not.toMatch(/subplanner/i);
  });

  it('is not shown on the status line or the welcome screen, whatever is stored', () => {
    const state = withBudget();
    expect(state.delegationOffered).toBe(false);
    expect(render(state).join('\n')).not.toMatch(DELEGATION);
    expect(render({ ...state, tasks: [], focus: 'chat' }).join('\n')).not.toMatch(DELEGATION);
  });

  it('shows it once its daemon says it is offered, and a budget is set', () => {
    const state = reduce(withBudget(), { type: 'settingsLoaded', settings: { run: { ...RUN_SETTINGS_DEFAULTS, delegationTokens: 5_000_000 }, delegationOffered: true } }).state;
    expect(render({ ...state, tasks: [], focus: 'chat' }).join('\n')).toMatch(/subplanners on/i);
  });
});
