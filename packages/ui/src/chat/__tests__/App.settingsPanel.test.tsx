import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within, fireEvent, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RUN_SETTINGS_DEFAULTS, SUBPLANNER_ACCOUNTING, SUBPLANNER_CHILD, SUBPLANNER_SCOPE, TREE_BUDGET_SUGGESTION, type GlobalRunSettings } from '@ordewell/core';

import App from '../../test/ChatApp';
import { api, post as send } from './webview';

const settings = (run: Partial<GlobalRunSettings> = {}, extra: { autonomous?: boolean; maxParallel?: number } = {}) => send({
  type: 'setRunSettings',
  autonomous: extra.autonomous ?? true,
  run: { ...RUN_SETTINGS_DEFAULTS, ...run },
  maxParallel: extra.maxParallel ?? 5,
  // The daemon offers delegation, as every one does but a kill-switched one (ADR-0056 M9).
  delegationOffered: true,
});
const runToggle = () => screen.getByRole('button', { name: 'Run' });
const row = (name: string) => within(screen.getByRole('group', { name }));

/** The Run block of the Settings panel: each click saves one setting through the host (ADR-0030). */
describe('run settings in the Settings panel', () => {
  beforeEach(() => {
    render(<App />);
    settings();
    fireEvent.click(runToggle());
    api.post.mockClear();
  });

  it('starts collapsed with a summary of the current values and no rows', () => {
    cleanup();
    render(<App />);
    settings({ supervisorLevel: 'act', mergeAtGatesAutomatically: true, autorun: false }, { maxParallel: 3 });
    expect(runToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Full · Supervisor: Act · Automerge on · Autorun off · 3 parallel')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Autonomy' })).toBeNull();
    fireEvent.click(runToggle());
    expect(runToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('group', { name: 'Autonomy' })).toBeInTheDocument();
    expect(screen.queryByText(/· 3 parallel/)).toBeNull();
  });

  it('draws each Run row as one segmented control, with its options in order', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    document.head.append(style);

    for (const name of ['Autonomy', 'Supervisor', 'Automerge', 'Autorun']) {
      const group = screen.getByRole('group', { name });
      expect(group.className).toContain('run-setting-pills');
      expect(getComputedStyle(group).borderTopWidth).toBe('1px');
      const options = within(group).getAllByRole('button');
      expect(options.length).toBeGreaterThan(1);
      for (const [i, option] of options.entries()) {
        // The group owns the border, and each divider belongs to the option
        // after the first, so a segment is one click target.
        expect(option.parentElement).toBe(group);
        expect(getComputedStyle(option).borderLeftWidth).toBe(i === 0 ? '0px' : '1px');
      }
    }

    const supervisor = screen.getByRole('group', { name: 'Supervisor' });
    expect(within(supervisor).getByRole('button', { name: 'Watch' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('leaves the Planned-with line to `ordewell trailer` and settings.json', () => {
    expect(screen.queryByText(/Planned-with/)).toBeNull();
  });

  it('keeps the Settings toggle outside the scrolling body', () => {
    const toggle = screen.getByRole('button', { name: /^Settings/ });
    expect(toggle.closest('.setup-panel-body')).toBeNull();
  });

  it('reports the Settings panel as expanded only while its body is shown', () => {
    const toggle = screen.getByRole('button', { name: /^Settings/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveClass('open');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveClass('open');
    expect(document.querySelector('.setup-panel-body')).toHaveClass('collapsed');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveClass('open');
  });

  it.each([
    ['Autonomy', 'Guarded', { autonomous: false }],
    ['Supervisor', 'Off', { run: { supervisorLevel: 'off' } }],
    ['Supervisor', 'Act', { run: { supervisorLevel: 'act' } }],
    ['Automerge', 'On', { run: { mergeAtGatesAutomatically: true } }],
    ['Autorun', 'On', { run: { autorun: true } }],
    ['Task connectors', 'On', { run: { tasksUseClaudeAiConnectors: true } }],
  ])('%s → %s posts %j', (name, label, change) => {
    fireEvent.click(row(name).getByRole('button', { name: label }));
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change });
  });

  it('marks the current value and posts nothing when it is clicked again', () => {
    expect(row('Supervisor').getByRole('button', { name: 'Watch' })).toHaveAttribute('aria-pressed', 'true');
    expect(row('Automerge').getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(row('Supervisor').getByRole('button', { name: 'Watch' }));
    expect(api.post).not.toHaveBeenCalled();
  });

  it('has Task connectors Off by default, saying what it lets tasks use', () => {
    expect(row('Task connectors').getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent('Let tasks use my claude.ai connectors');
  });

  it('has no Task connectors row for a host that does not know the setting', () => {
    settings({ tasksUseClaudeAiConnectors: undefined as unknown as boolean });
    expect(screen.queryByRole('group', { name: 'Task connectors' })).toBeNull();
  });

  it('says which Run choices follow this session and which are machine-wide', () => {
    const block = screen.getByRole('region', { name: 'Run' });

    expect(block).toHaveTextContent(/apply to this session; your last change is the default for new ones\./);
    expect(block).toHaveTextContent(/Autonomy and Parallel tasks apply to every session\./);
  });

  describe('Subplanners', () => {
    const budgetBox = () => screen.getByRole('textbox', { name: 'Tree budget' });
    const enable = () => fireEvent.click(row('Subplanners').getByRole('button', { name: 'On' }));

    it('is a switch, Off by default, with no budget row and the scope and child stated', () => {
      expect(row('Subplanners').getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('textbox', { name: 'Tree budget' })).toBeNull();
      const block = screen.getByRole('region', { name: 'Run' });
      expect(block).toHaveTextContent(SUBPLANNER_SCOPE);
      expect(block).toHaveTextContent(SUBPLANNER_CHILD);
      expect(block).not.toHaveTextContent(SUBPLANNER_ACCOUNTING);
    });

    // A budget sized from a guess spent itself planning (ADR-0055 D19): the box offers one, which the user confirms or changes.
    it('offers a first budget, says why, and sends nothing until the user turns it on', () => {
      enable();
      expect(api.post).not.toHaveBeenCalled();
      expect(budgetBox()).toHaveValue('200');
      const block = screen.getByRole('region', { name: 'Run' });
      expect(block).toHaveTextContent(SUBPLANNER_ACCOUNTING);
      expect(block).toHaveTextContent(TREE_BUDGET_SUGGESTION);
      expect(block).not.toHaveTextContent(/Under 30 million tokens/);

      fireEvent.change(budgetBox(), { target: { value: '2' } });
      expect(block).toHaveTextContent('Under 30 million tokens a tree may spend it all on planning and its first tasks and stop blocked: each delegated task needs at least 3 million.');
      fireEvent.click(screen.getByRole('button', { name: 'Use 200 million tokens' }));
      expect(budgetBox()).toHaveValue('200');
      expect(screen.queryByRole('button', { name: 'Use 200 million tokens' })).toBeNull();
      expect(block).toHaveTextContent('million tokens');
      fireEvent.change(budgetBox(), { target: { value: '' } });

      fireEvent.keyDown(budgetBox(), { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
      fireEvent.change(budgetBox(), { target: { value: '0' } });
      fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
      fireEvent.blur(budgetBox());
      expect(api.post).not.toHaveBeenCalled();
      expect(budgetBox()).toHaveAttribute('aria-invalid', 'true');

      fireEvent.change(budgetBox(), { target: { value: '7.5' } });
      fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 7_500_000 } } });
    });

    it('sends nothing and goes back to Off when the first enable is cancelled', () => {
      enable();
      fireEvent.change(budgetBox(), { target: { value: '5000000' } });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.post).not.toHaveBeenCalled();
      expect(screen.queryByRole('textbox', { name: 'Tree budget' })).toBeNull();
      expect(row('Subplanners').getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');

      enable();
      expect(budgetBox()).toHaveValue('200');
    });

    it('turns back on at the kept budget without asking for one', () => {
      settings({ delegationTokens: 0, delegationBudget: 750000 });
      expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent('Turning it on again uses the 0.75 million tokens you kept for a tree.');
      enable();
      expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 750000 } } });
      expect(screen.queryByRole('textbox', { name: 'Tree budget' })).toBeNull();
    });

    it('shows the budget in millions while on, changes it, and turns off keeping it', () => {
      settings({ delegationTokens: 100_000_000, delegationBudget: 100_000_000 });
      expect(budgetBox()).toHaveValue('100');
      fireEvent.change(budgetBox(), { target: { value: '7.5' } });
      fireEvent.keyDown(budgetBox(), { key: 'Enter' });
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 7_500_000 } } });

      fireEvent.click(row('Subplanners').getByRole('button', { name: 'Off' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 0 } } });
    });

    it('reads a full count typed in it as tokens, and says so before it is sent', () => {
      settings({ delegationTokens: 100_000_000, delegationBudget: 100_000_000 });
      fireEvent.change(budgetBox(), { target: { value: '200000000' } });
      expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent('A tree of plans may spend up to 200 million tokens.');
      fireEvent.blur(budgetBox());
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 200_000_000 } } });
      expect(budgetBox()).toHaveValue('200');
    });

    it('only warns of a low budget somebody saved, with one click to the suggestion', () => {
      settings({ delegationTokens: 10_000_000, delegationBudget: 10_000_000 });
      expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent(/Under 30 million tokens a tree/);
      fireEvent.blur(budgetBox());
      expect(api.post).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Use 200 million tokens' }));
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 200_000_000 } } });
    });

    it('offers the suggestion beside a low budget kept while off', () => {
      settings({ delegationTokens: 0, delegationBudget: 10_000_000 });
      fireEvent.click(screen.getByRole('button', { name: 'Use 200 million tokens' }));
      expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 200_000_000 } } });
    });

    it('says a change reaches this session with the next message, and no other open one', () => {
      const block = screen.getByRole('region', { name: 'Run' });
      expect(block).toHaveTextContent('A change of Subplanners applies to this session with your next message and is the default for new ones; other open sessions keep their own.');
      expect(block).toHaveTextContent('Supervisor, automerge and autorun apply to this session');
    });

    it('shows the tree\'s shape beside the budget while on, each with its hard cap, and sends one change at a time', () => {
      expect(screen.queryByRole('spinbutton', { name: 'Depth' })).toBeNull();
      settings({ delegationTokens: 100, delegationBudget: 100, delegationDepth: 2, delegatedTasksPerPlan: 8, tasksPerChildPlan: 30 });
      const block = screen.getByRole('region', { name: 'Run' });
      expect(screen.getByRole('spinbutton', { name: 'Depth' })).toHaveValue(2);
      expect(screen.getByRole('spinbutton', { name: 'Delegated tasks per plan' })).toHaveValue(8);
      expect(screen.getByRole('spinbutton', { name: 'Tasks per child plan' })).toHaveValue(30);
      expect(block).toHaveTextContent('at most 4');
      expect(block).toHaveTextContent('at most 30');
      expect(block).toHaveTextContent('at most 100');

      fireEvent.change(screen.getByRole('spinbutton', { name: 'Depth' }), { target: { value: '4' } });
      fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Depth' }), { key: 'Enter' });
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationDepth: 4 } } });
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Tasks per child plan' }), { target: { value: '100' } });
      fireEvent.blur(screen.getByRole('spinbutton', { name: 'Tasks per child plan' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { tasksPerChildPlan: 100 } } });
    });

    it('sends nothing past a hard cap', () => {
      settings({ delegationTokens: 100, delegationBudget: 100 });
      for (const [name, over] of [['Depth', '5'], ['Delegated tasks per plan', '31'], ['Tasks per child plan', '101']] as const) {
        const box = screen.getByRole('spinbutton', { name });
        fireEvent.change(box, { target: { value: over } });
        fireEvent.keyDown(box, { key: 'Enter' });
        fireEvent.blur(box);
        expect(box).toHaveAttribute('aria-invalid', 'true');
      }
      expect(api.post).not.toHaveBeenCalled();
    });

    it('shows no shape while Subplanners is off, the limits being kept', () => {
      settings({ delegationTokens: 0, delegationBudget: 100, delegationDepth: 3 });
      expect(screen.queryByRole('spinbutton', { name: 'Depth' })).toBeNull();
    });

    it('summarises as Subplanners on', () => {
      fireEvent.click(runToggle());
      settings({ delegationTokens: 100, delegationBudget: 100 });
      expect(screen.getByText(/Subplanners on/)).toBeInTheDocument();
    });
  });

  it('says what the Parallel limit counts', () => {
    expect(screen.getByText("Up to 5 tasks at once in a run. The tasks of its subplanners and their planning turns count too. Scripts that only wait outside the checkout don't count. Each open run has its own limit.")).toBeInTheDocument();
  });

  it('a number commits on Enter, any whole number at or above its floor', () => {
    const parallel = screen.getByRole('spinbutton', { name: 'Parallel tasks' });
    expect(parallel).toHaveValue(5);
    fireEvent.change(parallel, { target: { value: '17' } });
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.keyDown(parallel, { key: 'Enter' });
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { maxParallel: 17 } });
  });

  it('a number commits on blur too', () => {
    const retries = screen.getByRole('spinbutton', { name: 'Supervisor retries' });
    fireEvent.change(retries, { target: { value: '0' } });
    fireEvent.blur(retries);
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { supervisorRetryLimit: 0 } } });
  });

  it.each([
    ['Parallel tasks', '0'],
    ['Supervisor retries', '-1'],
    ['Parallel tasks', '2.5'],
    ['Parallel tasks', ''],
  ])('%s refuses %j: marked invalid, never sent', (name, typed) => {
    const input = screen.getByRole('spinbutton', { name });
    fireEvent.change(input, { target: { value: typed } });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('shows the host\'s value again when the host answers, whatever was typed', () => {
    const parallel = screen.getByRole('spinbutton', { name: 'Parallel tasks' });
    fireEvent.change(parallel, { target: { value: '0' } });
    settings({}, { maxParallel: 8 });
    expect(parallel).toHaveValue(8);
    expect(parallel).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('never offers a Supervisor reads row, at Off, Watch or Act', () => {
    for (const supervisorLevel of ['off', 'watch', 'act'] as const) {
      settings({ supervisorLevel });
      expect(screen.queryByRole('spinbutton', { name: 'Supervisor reads' })).toBeNull();
      expect(screen.queryByText('Supervisor reads')).toBeNull();
    }
  });

  it('keeps Supervisor retries and the rest when the level changes with the panel open, and never brings reads back', () => {
    settings({ supervisorLevel: 'act' });
    expect(screen.getByRole('spinbutton', { name: 'Supervisor retries' })).toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: 'Supervisor reads' })).toBeNull();

    settings({ supervisorLevel: 'off' });
    expect(screen.queryByRole('spinbutton', { name: 'Supervisor retries' })).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: 'Supervisor reads' })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Parallel tasks' })).toBeInTheDocument();

    settings({ supervisorLevel: 'watch' });
    expect(screen.getByRole('spinbutton', { name: 'Supervisor retries' })).toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', { name: 'Supervisor reads' })).toBeNull();
  });

  it('saves another setting without mentioning a manually configured read budget', () => {
    settings({ supervisorLevel: 'watch', wakeUpReadBudget: 30 });
    expect(screen.queryByRole('spinbutton', { name: 'Supervisor reads' })).toBeNull();

    fireEvent.click(row('Supervisor').getByRole('button', { name: 'Off' }));
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { supervisorLevel: 'off' } } });
    expect(api.post).not.toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { wakeUpReadBudget: RUN_SETTINGS_DEFAULTS.wakeUpReadBudget } } });
  });

  it('/settings opens a collapsed panel and a collapsed Run section, and focuses Run', () => {
    fireEvent.click(runToggle());
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    expect(document.querySelector('.setup-panel-body')).toHaveClass('collapsed');

    send({ type: 'openSettings' });

    expect(document.querySelector('.setup-panel-body')).not.toHaveClass('collapsed');
    expect(screen.getByRole('region', { name: 'Run' })).toHaveFocus();
    expect(runToggle()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(runToggle());
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    send({ type: 'openSettings' });
    expect(runToggle()).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('a supervisor stopped for the run, in the Run block', () => {
  const plan = {
    tasks: [], generatedAt: '', lastUpdated: '', status: 'running' as const, runners: ['claude-code'],
    runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' as const, unsupervised: 'its wake-up turn failed twice' },
  };

  it('says why and turns it back on at the level already chosen', () => {
    render(<App />);
    settings({ supervisorLevel: 'act' });
    send({ type: 'planUpdated', plan });
    fireEvent.click(runToggle());
    expect(screen.getByText('Stopped for this run: its wake-up turn failed twice')).toBeInTheDocument();
    api.post.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Turn back on' }));

    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { supervisorLevel: 'act' } } });
    send({ type: 'planUpdated', plan: { ...plan, runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' } } });
    expect(screen.queryByRole('button', { name: 'Turn back on' })).toBeNull();
  });
});

describe('a supervisor the wake-up rate guard paused, in the Run block', () => {
  const plan = {
    tasks: [], generatedAt: '', lastUpdated: '', status: 'running' as const, runners: ['claude-code'],
    runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' as const, pausedUntil: Date.UTC(2026, 11, 3, 21, 30) },
  };

  it('says it is paused and until when, and Resume now ends the pause at the level already chosen', () => {
    render(<App />);
    settings({ supervisorLevel: 'act' });
    send({ type: 'planUpdated', plan });
    fireEvent.click(runToggle());
    expect(screen.getByText(/^Paused by its wake-up rate guard until \d/)).toBeInTheDocument();
    api.post.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));

    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { supervisorLevel: 'act' } } });
    send({ type: 'planUpdated', plan: { ...plan, runSettings: { mergeAtGatesAutomatically: false, supervisorLevel: 'act' } } });
    expect(screen.queryByRole('button', { name: 'Resume now' })).toBeNull();
    expect(screen.queryByText(/^Paused by its wake-up rate guard/)).toBeNull();
  });
});
