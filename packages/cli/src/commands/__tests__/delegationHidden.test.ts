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
 * M9). These tests hold what a kill-switched build, and a terminal that has
 * not heard its daemon say it is offered, show of it: nothing.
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

async function helpWith(env: string | undefined): Promise<{ commands: string[]; help: string }> {
  vi.resetModules();
  if (env === undefined) vi.stubEnv('ORDEWELL_DELEGATION', ''); else vi.stubEnv('ORDEWELL_DELEGATION', env);
  const { COMMANDS } = await import('../registry');
  const { printHelp } = await import('../../help');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  printHelp();
  const help = log.mock.calls.flat().join('\n');
  log.mockRestore();
  return { commands: Object.keys(COMMANDS), help };
}

describe('delegation in the CLI', () => {
  it('is an `ordewell` command in --help, with no variable set', async () => {
    const { commands, help } = await helpWith(undefined);
    expect(commands).toContain('delegation');
    expect(help).toContain('ordewell delegation [on|off|<tokens>]');
    expect(help).toContain('--raise <tokens> and --answer <words>');
  });

  it('is not in --help under this shell\'s kill switch, and runs for its daemon to answer', async () => {
    const { commands, help } = await helpWith('0');
    // The daemon may run under another environment: its word decides, and `handleDelegation` reads it.
    expect(commands).toContain('delegation');
    expect(help).not.toMatch(DELEGATION);
    expect(help).not.toContain('--raise');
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
    expect(render({ ...state, tasks: [], focus: 'chat' }).join('\n')).toMatch(/delegation/i);
  });
});
