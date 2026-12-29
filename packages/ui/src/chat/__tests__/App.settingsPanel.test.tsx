import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, within, fireEvent, cleanup } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RUN_SETTINGS_DEFAULTS, SUBPLANNER_CHILD, SUBPLANNER_SCOPE, TASK_CONNECTORS_HINT, type GlobalRunSettings } from '@ordewell/core';

import App from '../../test/ChatApp';
import { api, post as send } from './webview';

const settings = (run: Partial<GlobalRunSettings> = {}, extra: { autonomous?: boolean; maxParallel?: number; traces?: import('@ordewell/core').TraceSettings } = {}) => send({
  type: 'setRunSettings',
  autonomous: extra.autonomous ?? true,
  run: { ...RUN_SETTINGS_DEFAULTS, ...run },
  maxParallel: extra.maxParallel ?? 5,
  traces: extra.traces,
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

  it('offers trace export only when the host sends a destination setting', () => {
    const name = 'Send run traces to a local receiver';
    expect(screen.queryByRole('group', { name })).toBeNull();
    settings({}, { traces: { enabled: true, port: 4318, path: '/v1/traces' } });
    const port = screen.getByRole('spinbutton', { name: 'Port' });
    fireEvent.change(port, { target: { value: '6006' } });
    fireEvent.blur(port);
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { traces: { port: 6006 } } });
    const path = screen.getByRole('textbox', { name: 'Path' });
    fireEvent.change(path, { target: { value: '/coll' } });
    settings({}, { traces: { enabled: true, port: 6006, path: '/v1/traces' } });
    expect(path).toHaveValue('/coll');
    fireEvent.blur(path);
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { traces: { path: '/coll' } } });
    fireEvent.click(row(name).getByText('Off'));
    expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { traces: { enabled: false } } });
    settings({}, { traces: { enabled: false, port: 6006, path: '/coll' } });
    expect(screen.queryByLabelText('Path')).toBeNull();
  });

  it('starts collapsed with a summary of the current values and no rows', () => {
    cleanup();
    render(<App />);
    settings({ supervisorLevel: 'act', mergeAtGatesAutomatically: true, autorun: false }, { maxParallel: 3 });
    expect(runToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Full · Supervisor: Act · Automerge on · Autorun off · 3 parallel · Subplanners on')).toBeInTheDocument();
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
    expect(screen.getByRole('region', { name: 'Run' })).toHaveTextContent(TASK_CONNECTORS_HINT);
  });

  it('has no Task connectors row for a host that does not know the setting', () => {
    settings({ tasksUseClaudeAiConnectors: undefined as unknown as boolean });
    expect(screen.queryByRole('group', { name: 'Task connectors' })).toBeNull();
  });

  it('says which Run choices follow this session and which are machine-wide', () => {
    const block = screen.getByRole('region', { name: 'Run' });

    expect(block).toHaveTextContent(/Supervisor, automerge and autorun apply to this session and new ones\./);
    expect(block).toHaveTextContent(/Autonomy, Parallel tasks and Task connectors apply to every session\./);

    settings({ tasksUseClaudeAiConnectors: undefined as unknown as boolean });
    expect(block).toHaveTextContent(/Autonomy and Parallel tasks apply to every session\./);
  });

  describe('Subplanners', () => {
    const limitBox = () => screen.getByRole('textbox', { name: 'Limit for each subplanner' });
    const button = (name: string) => screen.getByRole('button', { name });
    const run = () => screen.getByRole('region', { name: 'Run' });
    const HINT = "Covers it and everything it starts. When it's reached, work pauses and Ordewell asks you.";
    const off = () => settings({ delegationTokens: 0 });
    const enable = () => fireEvent.click(row('Subplanners').getByRole('button', { name: 'On' }));

    it('is a switch, On by default, with no limit row once off and the scope and child stated', () => {
      expect(row('Subplanners').getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true');
      off();
      expect(row('Subplanners').getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('group', { name: 'Limit for each subplanner' })).toBeNull();
      const block = screen.getByRole('region', { name: 'Run' });
      expect(block).toHaveTextContent(SUBPLANNER_SCOPE);
      expect(block).toHaveTextContent(`${SUBPLANNER_CHILD} Turning it on asks you to confirm.`);
    });

    it('turns on in one click at 200 million where no other was chosen, and leaves the question to the host', () => {
      off();
      enable();
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 200_000_000 } } });
      expect(screen.queryByRole('textbox', { name: 'Limit for each subplanner' })).toBeNull();
    });

    it('turns back on at the number kept, or with no limit where that was chosen', () => {
      settings({ delegationTokens: 0, delegationBudget: 750000 });
      enable();
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 750000 } } });
      settings({ delegationTokens: 0, delegationBudget: 750000, delegationUnlimited: true });
      enable();
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationUnlimited: true } } });
    });

    it('says the limit, what it means, and offers Change and then No limit', () => {
      settings({ delegationTokens: 200_000_000, delegationBudget: 200_000_000 });
      const limit = screen.getByRole('group', { name: 'Limit for each subplanner' });
      expect(limit).toHaveTextContent(`Limit for each subplanner: 200M tokensChangeNo limit${HINT}`);
      expect(within(limit).getAllByRole('button').map((one) => one.textContent)).toEqual(['Change', 'No limit']);
    });

    it('changes it in millions, reading a full count as tokens, and sends it only on Save or Enter', () => {
      settings({ delegationTokens: 100_000_000, delegationBudget: 100_000_000 });
      fireEvent.click(button('Change'));
      expect(limitBox()).toHaveValue('100');
      expect(limitBox()).toHaveFocus();
      fireEvent.change(limitBox(), { target: { value: '7.5' } });
      fireEvent.blur(limitBox());
      expect(api.post).not.toHaveBeenCalled();
      fireEvent.keyDown(limitBox(), { key: 'Enter' });
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 7_500_000 } } });
      expect(button('Change')).toHaveFocus();

      fireEvent.click(button('Change'));
      fireEvent.change(limitBox(), { target: { value: '200000000' } });
      fireEvent.click(button('Save'));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 200_000_000 } } });

      fireEvent.click(row('Subplanners').getByRole('button', { name: 'Off' }));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 0 } } });
    });

    it('refuses one under 3 million, warns under 30, and sends nothing of a box that was cancelled or left as it was', () => {
      settings({ delegationTokens: 100_000_000, delegationBudget: 100_000_000 });
      fireEvent.click(button('Change'));
      fireEvent.change(limitBox(), { target: { value: '2.9' } });
      expect(run()).toHaveTextContent('At least 3M tokens: with less, a subplanner cannot plan.');
      expect(limitBox()).toHaveAttribute('aria-invalid', 'true');
      expect(button('Save')).toBeDisabled();
      fireEvent.keyDown(limitBox(), { key: 'Enter' });
      fireEvent.change(limitBox(), { target: { value: '5' } });
      expect(run()).toHaveTextContent('Under 30M tokens, a subplanner may stop to ask you before it gets much done.');
      expect(button('Save')).toBeEnabled();
      fireEvent.change(limitBox(), { target: { value: '' } });
      expect(limitBox()).toHaveAttribute('aria-invalid', 'false');
      expect(button('Save')).toBeDisabled();
      fireEvent.keyDown(limitBox(), { key: 'Escape' });
      fireEvent.click(button('Change'));
      expect(limitBox()).toHaveValue('100');
      fireEvent.click(button('Save'));
      expect(api.post).not.toHaveBeenCalled();
    });

    it('takes No limit in one click, says what that can cost in one line, and Change brings a number back', () => {
      settings({ delegationTokens: 40_000_000, delegationBudget: 40_000_000 });
      fireEvent.click(button('No limit'));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationUnlimited: true } } });
      settings({ delegationTokens: 40_000_000, delegationBudget: 40_000_000, delegationUnlimited: true });
      const limit = screen.getByRole('group', { name: 'Limit for each subplanner' });
      expect(limit).toHaveTextContent('Limit for each subplanner: noneChangeWith a paid API key, this can get expensive.');
      expect(within(limit).queryByRole('button', { name: 'No limit' })).toBeNull();
      fireEvent.click(button('Change'));
      expect(limitBox()).toHaveValue('40');
      fireEvent.click(button('Save'));
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationTokens: 40_000_000 } } });
    });

    it('offers no No limit where the daemon is older than the choice', () => {
      settings({ delegationTokens: 40_000_000, delegationUnlimited: undefined as unknown as boolean });
      expect(button('Change')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'No limit' })).toBeNull();
    });

    it('says a change reaches this session with the next message, and no other open one', () => {
      const block = screen.getByRole('region', { name: 'Run' });
      expect(block).toHaveTextContent('Changes to Subplanners reach this session with your next message, and new sessions; other open ones keep theirs. Turned off: a subplanner already at work finishes what it is running, then ends.');
      expect(block).toHaveTextContent('Supervisor, automerge and autorun apply to this session');
    });

    it('shows the depth beside the limit while on, with its hard cap, and no limit on a plan\'s tasks', () => {
      off();
      expect(screen.queryByRole('spinbutton', { name: 'Depth' })).toBeNull();
      settings({ delegationTokens: 100, delegationBudget: 100, delegationDepth: 2 });
      const block = screen.getByRole('region', { name: 'Run' });
      expect(screen.getByRole('spinbutton', { name: 'Depth' })).toHaveValue(2);
      expect(screen.queryByRole('spinbutton', { name: /tasks per/i })).toBeNull();
      expect(block).toHaveTextContent('at most 4');

      fireEvent.change(screen.getByRole('spinbutton', { name: 'Depth' }), { target: { value: '4' } });
      fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Depth' }), { key: 'Enter' });
      expect(api.post).toHaveBeenLastCalledWith({ type: 'changeSettings', change: { run: { delegationDepth: 4 } } });
    });

    it('sends nothing past a hard cap', () => {
      settings({ delegationTokens: 100, delegationBudget: 100 });
      const box = screen.getByRole('spinbutton', { name: 'Depth' });
      fireEvent.change(box, { target: { value: '5' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      fireEvent.blur(box);
      expect(box).toHaveAttribute('aria-invalid', 'true');
      expect(api.post).not.toHaveBeenCalled();
    });

    it('shows no depth while Subplanners is off, it being kept', () => {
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
    expect(screen.getByText("Up to 5 tasks at once in each run. Its subplanners' tasks count too; their planning and scripts that only wait outside the checkout don't.")).toBeInTheDocument();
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
